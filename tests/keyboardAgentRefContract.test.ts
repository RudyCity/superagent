import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { KEYBOARD_AGENT_REF_METHODS, createKeyboardAgentRefMock } from "./helpers/keyboardAgentRefMock.js";

const HOOK_SOURCE = fs.readFileSync("src/hooks/useKeyboardHandler.ts", "utf-8");

/** Methods the hook actually calls through the optional ref. */
function calledMethods(): string[] {
  return [...HOOK_SOURCE.matchAll(/agentRef\.current\?\.([A-Za-z_$][\w$]*)\(/g)].map((match) => match[1]);
}

describe("shared keyboard agentRef mock", () => {
  it("defines every method useKeyboardHandler calls on agentRef.current", () => {
    const called = [...new Set(calledMethods())];
    expect(called.length).toBeGreaterThan(0);
    const missing = called.filter((name) => !(KEYBOARD_AGENT_REF_METHODS as readonly string[]).includes(name));
    expect(
      missing,
      `useKeyboardHandler calls agentRef.current?.${missing.join("() / ")}() but tests/helpers/keyboardAgentRefMock.ts does not provide it`
    ).toEqual([]);
  });

  it("keeps the advertised list free of methods the hook no longer calls", () => {
    const called = new Set(calledMethods());
    const stale = KEYBOARD_AGENT_REF_METHODS.filter((name) => !called.has(name));
    expect(
      stale,
      `the shared mock still advertises ${stale.join(", ")} but useKeyboardHandler no longer calls it`
    ).toEqual([]);
  });

  it("returns a callable stub for each advertised method", () => {
    const { current } = createKeyboardAgentRefMock();
    for (const name of KEYBOARD_AGENT_REF_METHODS) {
      expect(typeof (current as unknown as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("defaults isAgentRunning to false and lets a test override it", () => {
    expect(createKeyboardAgentRefMock().current!.isAgentRunning()).toBe(false);
    expect(createKeyboardAgentRefMock({ isAgentRunning: () => true }).current!.isAgentRunning()).toBe(true);
  });
});
