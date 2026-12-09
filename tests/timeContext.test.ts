import { describe, expect, it } from "vitest";
import {
  buildTimeContext,
  buildTimeContextForStep,
  countUserTurns,
  formatElapsed,
  formatUtcOffset,
  formatZonedTimestamp,
  isTimeContextEnabled,
  normalizeClientTimeZone,
  resetTimeContext,
  resolveTimeZone,
  zoneOffsetMinutes,
} from "../src/core/context/timeContext.js";

const INSTANT = new Date("2026-12-08T10:39:30.000Z");

describe("formatZonedTimestamp", () => {
  it("renders the instant in the requested zone with its IANA tag", () => {
    expect(formatZonedTimestamp(INSTANT, "Asia/Jakarta")).toBe("2026-12-08T17:39:30+07:00[Asia/Jakarta]");
  });

  it("follows daylight saving time for the same zone", () => {
    expect(formatZonedTimestamp(new Date("2026-01-15T12:00:00.000Z"), "America/New_York"))
      .toBe("2026-01-15T07:00:00-05:00[America/New_York]");
    expect(formatZonedTimestamp(new Date("2026-07-15T12:00:00.000Z"), "America/New_York"))
      .toBe("2026-07-15T08:00:00-04:00[America/New_York]");
  });
});

describe("zoneOffsetMinutes", () => {
  it("reports minutes east of UTC, including negative offsets", () => {
    expect(zoneOffsetMinutes(INSTANT, "Asia/Jakarta")).toBe(420);
    expect(zoneOffsetMinutes(INSTANT, "UTC")).toBe(0);
    expect(zoneOffsetMinutes(new Date("2026-01-15T12:00:00.000Z"), "America/New_York")).toBe(-300);
  });
});

describe("formatUtcOffset", () => {
  it("pads hours and minutes", () => {
    expect(formatUtcOffset(420)).toBe("+07:00");
    expect(formatUtcOffset(0)).toBe("+00:00");
    expect(formatUtcOffset(-240)).toBe("-04:00");
    expect(formatUtcOffset(330)).toBe("+05:30");
  });
});

describe("resolveTimeZone", () => {
  it("keeps a valid zone and falls back for an invalid one", () => {
    expect(resolveTimeZone("Asia/Jakarta")).toBe("Asia/Jakarta");
    const fallback = resolveTimeZone("Not/AZone");
    expect(fallback).not.toBe("Not/AZone");
    expect(() => new Intl.DateTimeFormat("en-US", { timeZone: fallback })).not.toThrow();
  });
});

describe("formatElapsed", () => {
  it("scales the unit to the magnitude", () => {
    expect(formatElapsed(null)).toBe("unavailable");
    expect(formatElapsed(-1)).toBe("unavailable");
    expect(formatElapsed(400)).toBe("under 1s");
    expect(formatElapsed(45_000)).toBe("45s");
    expect(formatElapsed(661_000)).toBe("11m 1s");
    expect(formatElapsed(600_000)).toBe("10m");
    expect(formatElapsed(7_500_000)).toBe("2h 5m");
    expect(formatElapsed(97_200_000)).toBe("1d 3h");
  });
});

describe("normalizeClientTimeZone", () => {
  it("accepts a real IANA zone and trims it", () => {
    expect(normalizeClientTimeZone(" Asia/Jakarta ")).toBe("Asia/Jakarta");
    expect(normalizeClientTimeZone("America/New_York")).toBe("America/New_York");
  });

  it("drops untrusted values instead of echoing them into the prompt", () => {
    expect(normalizeClientTimeZone(undefined)).toBeUndefined();
    expect(normalizeClientTimeZone(null)).toBeUndefined();
    expect(normalizeClientTimeZone(42)).toBeUndefined();
    expect(normalizeClientTimeZone("")).toBeUndefined();
    expect(normalizeClientTimeZone("Not/AZone")).toBeUndefined();
    expect(normalizeClientTimeZone("A".repeat(65))).toBeUndefined();
  });
});

describe("isTimeContextEnabled", () => {
  it("defaults to ON and only an explicit false disables it", () => {
    expect(isTimeContextEnabled(undefined)).toBe(true);
    expect(isTimeContextEnabled({})).toBe(true);
    expect(isTimeContextEnabled({ timeContextEnabled: true })).toBe(true);
    expect(isTimeContextEnabled({ timeContextEnabled: false })).toBe(false);
  });
});

describe("buildTimeContext", () => {
  it("marks itself authoritative and states the zone, position and elapsed time", () => {
    const context = buildTimeContext({
      now: INSTANT,
      timeZone: "Asia/Jakarta",
      turn: 2,
      step: 35,
      previous: { at: INSTANT.getTime() - 661_000, turn: 2, step: 34 },
    });

    expect(context).toContain("time-context");
    expect(context).toContain("Supersedes earlier snapshots");
    expect(context).toContain("2026-12-08T17:39:30+07:00[Asia/Jakarta]");
    expect(context).toContain("turn 2, step 35");
    expect(context).toContain("Time zone in use: Asia/Jakarta");
    expect(context).toContain("Interpret otherwise-unqualified dates and times in this zone");
    expect(context).toContain("Elapsed since the preceding step context: 11m 1s.");
  });

  it("reports the elapsed clock as unavailable without a previous snapshot", () => {
    const context = buildTimeContext({ now: INSTANT, timeZone: "UTC", step: 1 });
    expect(context).toContain("Elapsed since the preceding step context: unavailable.");
    expect(context).toContain("while preparing step 1:");
  });

  it("does not invent a position when none is supplied", () => {
    expect(buildTimeContext({ now: INSTANT, timeZone: "UTC" })).toContain("while preparing this step:");
  });

  it("renders the client zone as authoritative when the request supplies one", () => {
    const context = buildTimeContext({
      now: INSTANT,
      browserTimeZone: "America/New_York",
      turn: 1,
      step: 2,
    });

    expect(context).toContain("2026-12-08T05:39:30-05:00[America/New_York]");
    expect(context).toContain("Browser time zone for this request: America/New_York.");
    expect(context).not.toContain("Time zone in use:");
  });

  it("ignores a junk client zone and keeps the host zone", () => {
    const context = buildTimeContext({ now: INSTANT, browserTimeZone: "Mars/Olympus", timeZone: "UTC" });

    expect(context).toContain("2026-12-08T10:39:30+00:00[UTC]");
    expect(context).toContain("Time zone in use: UTC");
    expect(context).not.toContain("Browser time zone");
  });
});

describe("buildTimeContextForStep", () => {
  it("anchors the elapsed clock to the previous step and keeps it across a same-step rebuild", () => {
    const agent = {};
    resetTimeContext(agent);

    const first = buildTimeContextForStep(agent, { turn: 1, step: 1 }, INSTANT);
    expect(first).toContain("Elapsed since the preceding step context: unavailable.");

    const sameStep = buildTimeContextForStep(agent, { turn: 1, step: 1 }, new Date(INSTANT.getTime() + 5_000));
    expect(sameStep).toContain("Elapsed since the preceding step context: unavailable.");

    const nextStep = buildTimeContextForStep(agent, { turn: 1, step: 2 }, new Date(INSTANT.getTime() + 65_000));
    expect(nextStep).toContain("Elapsed since the preceding step context: 1m 5s.");
    expect(nextStep).toContain("step 2");
  });

  it("starts a new clock when a new turn begins", () => {
    const agent = {};
    buildTimeContextForStep(agent, { turn: 1, step: 4 }, INSTANT);
    const newTurn = buildTimeContextForStep(agent, { turn: 2, step: 1 }, new Date(INSTANT.getTime() + 120_000));
    expect(newTurn).toContain("turn 2, step 1");
    expect(newTurn).toContain("Elapsed since the preceding step context: 2m.");
  });
});

describe("countUserTurns", () => {
  it("counts genuine requests and ignores runtime bookkeeping messages", () => {
    const turns = countUserTurns([
      { role: "user", content: "first request" },
      { role: "assistant", content: "working" },
      { role: "user", content: "[RMemory Agent Memory Context]: recalled facts" },
      { role: "user", content: "[System Conversation Summary]: earlier work" },
      { role: "tool", content: "" },
      { role: "user", content: [{ type: "text", text: "second request" }] },
    ]);

    expect(turns).toBe(2);
  });
});

describe("ContextBuilder injection", () => {
  it("appends a fresh authoritative time block to every step context", async () => {
    const { Agent } = await import("../src/core/agent.js");
    const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
    const agent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "test-time-context",
    } as any);
    agent.getHistory().addUserMessage("Jam berapa sekarang?");

    agent.stepCount = 1;
    const first = await ContextBuilder.buildContext(agent);
    expect(first.dynamicContext).toContain("time-context");
    expect(first.dynamicContext).toContain("Supersedes earlier snapshots");
    expect(first.dynamicContext).toContain("turn 1, step 1");
    expect(first.dynamicContext).toContain("Elapsed since the preceding step context: unavailable.");
    // The block rides the prompt tail, so the system-prompt prefix stays cacheable.
    expect(first.finalSystemPrompt).not.toContain("Supersedes earlier snapshots");
    expect(JSON.stringify(first.messages.at(-1)?.content)).toContain("Supersedes earlier snapshots");

    agent.stepCount = 2;
    const second = await ContextBuilder.buildContext(agent);
    expect(second.dynamicContext).toContain("turn 1, step 2");
    expect(second.dynamicContext).toMatch(/Elapsed since the preceding step context: (under 1s|\d+[smh])/);

    // A client-reported zone (desktop/browser) becomes the authoritative one.
    agent.browserTimeZone = "Europe/London";
    agent.stepCount = 3;
    const third = await ContextBuilder.buildContext(agent);
    expect(third.dynamicContext).toContain("Browser time zone for this request: Europe/London.");
    expect(third.dynamicContext).toContain("[Europe/London]");
  });

  it("never writes the block back into the stored transcript or the user's message", async () => {
    const { Agent } = await import("../src/core/agent.js");
    const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
    const agent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "test-time-context-transcript",
    } as any);
    agent.getHistory().addUserMessage("plain text request");
    agent.getHistory().addUserMessage([
      { type: "text", text: "multimodal request" },
      { type: "image", image: "data:image/png;base64,AAAA", mimeType: "image/png" },
    ]);

    agent.stepCount = 1;
    const built = await ContextBuilder.buildContext(agent);
    // Sanity: the block really did go into the request payload.
    expect(JSON.stringify(built.messages)).toContain("Supersedes earlier snapshots");

    const stored = agent.getHistory().getMessages().filter((m: any) => m.role === "user");
    expect(JSON.stringify(stored)).not.toContain("Supersedes earlier snapshots");
    expect(stored[0].content).toBe("plain text request");
    expect(stored[1].content).toHaveLength(2);
    expect((stored[1].content as any[])[0].text).toBe("multimodal request");
  });
});
