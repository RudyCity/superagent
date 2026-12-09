import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptBroker } from "../src/core/conversation/promptBroker.js";

afterEach(() => {
  vi.useRealTimers();
});

function entry<T>(resolve: (value: T) => void, overrides: Partial<{ sessionId: string; workspace: string }> = {}) {
  return { resolve, sessionId: "s1", workspace: "D:/ws", ...overrides };
}

describe("PromptBroker", () => {
  it("resolves exactly once and removes the entry", () => {
    const broker = new PromptBroker<boolean>(false);
    const resolve = vi.fn();
    broker.add("p1", entry(resolve));

    expect(broker.resolve("p1", true)).toBe(true);
    expect(broker.resolve("p1", false)).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(true);
    expect(broker.size).toBe(0);
  });

  it("expires with the fail-closed value once the TTL elapses", () => {
    vi.useFakeTimers();
    const broker = new PromptBroker<boolean>(false);
    const resolve = vi.fn();
    broker.add("p1", entry(resolve), 5_000);

    vi.advanceTimersByTime(4_999);
    expect(resolve).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resolve).toHaveBeenCalledWith(false);
    expect(broker.size).toBe(0);
  });

  it("does not expire after an explicit decision", () => {
    vi.useFakeTimers();
    const broker = new PromptBroker<boolean>(false);
    const resolve = vi.fn();
    broker.add("p1", entry(resolve), 5_000);
    broker.resolve("p1", true);

    vi.advanceTimersByTime(10_000);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("resolves by predicate without touching unrelated sessions", () => {
    const broker = new PromptBroker<boolean>(false);
    const owned = vi.fn();
    const foreign = vi.fn();
    broker.add("a", entry(owned, { sessionId: "s1" }));
    broker.add("b", entry(foreign, { sessionId: "s2" }));

    expect(broker.resolveAll(candidate => candidate.sessionId === "s1", false)).toBe(1);
    expect(owned).toHaveBeenCalledWith(false);
    expect(foreign).not.toHaveBeenCalled();
    expect(broker.size).toBe(1);
  });
});
