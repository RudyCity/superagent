import type { MutableRefObject } from "react";
import type { Agent } from "../../src/core/agent.js";

/**
 * Every method `useKeyboardHandler` invokes on `agentRef.current`.
 *
 * `tests/keyboardAgentRefContract.test.ts` re-derives this list from the hook
 * source and fails when the hook calls something missing here, so a new call
 * site can no longer leave six suites failing on a cryptic TypeError.
 */
export const KEYBOARD_AGENT_REF_METHODS = [
  "abort",
  "getCurrentHistoryFilePath",
  "isAgentRunning",
  "sendMessage",
] as const;

/** Default `agentRef.current` body shared by keyboard-hook tests. */
export function keyboardAgentRefStub(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    abort: () => {},
    getCurrentHistoryFilePath: () => "",
    isAgentRunning: () => false,
    sendMessage: () => {},
    // Read before the async paths settle, so the default must exist.
    wasRunningBeforeAbort: false,
    planState: "IDLE",
    ...overrides,
  };
}

/**
 * Complete `agentRef` for a `useKeyboardHandler` test. The hook declares the
 * ref as required, which is why an omitted or partial mock throws.
 */
export function createKeyboardAgentRefMock(
  overrides: Record<string, unknown> = {}
): MutableRefObject<Agent | null> {
  return { current: keyboardAgentRefStub(overrides) as unknown as Agent };
}
