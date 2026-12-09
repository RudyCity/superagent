import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLI_IDLE_MS, DEFAULT_IDLE_MS, SESSION_BOUND_ELSEWHERE,
  decideSessionBinding, decideSessionRelease, isSessionHarvestable,
  normalizeChatWorkspace, sameChatWorkspace,
} from "../src/core/runtime/sessionBinding.js";

const target = { workspace: "D:\\work\\alpha", mode: "single", clientMode: "tline" };

describe("session binding ownership", () => {
  it("normalizes separators and Windows casing", () => {
    expect(sameChatWorkspace("D:\\work\\alpha", "d:/WORK/alpha")).toBe(true);
    expect(normalizeChatWorkspace("D:/work/alpha/")).toBe("d:/work/alpha");
    expect(sameChatWorkspace("D:\\work\\alpha", "D:\\work\\beta")).toBe(false);
    expect(sameChatWorkspace("ssh://Host/Repo", "ssh://host/repo")).toBe(true);
  });

  it("allows the same workspace and mode", () => {
    expect(decideSessionBinding({ existing: { ...target }, target }).allow).toBe(true);
    expect(decideSessionBinding({ target }).allow).toBe(true);
  });

  it("rejects a live binding from another workspace with an actionable code", () => {
    const decision = decideSessionBinding({
      existing: { workspace: "G:\\project\\cika", mode: "single", clientMode: "tline" },
      target,
    });
    expect(decision.allow).toBe(false);
    if (decision.allow) return;
    expect(decision.statusCode).toBe(409);
    expect(decision.code).toBe(SESSION_BOUND_ELSEWHERE);
    expect(decision.boundWorkspace).toBe("G:\\project\\cika");
    expect(decision.reason).toContain("different workspace");
  });

  it("rejects a mode or client-mode change on the same workspace", () => {
    expect(decideSessionBinding({
      existing: { workspace: target.workspace, mode: "multi", clientMode: "tline" }, target,
    }).allow).toBe(false);
    expect(decideSessionBinding({
      existing: { workspace: target.workspace, mode: "single", clientMode: "chrome-extension" }, target,
    }).allow).toBe(false);
  });

  it("keeps history ownership after the Core restarts and the map is empty", () => {
    const decision = decideSessionBinding({
      storedHistoryWorkspace: "G:\\project\\cika", target,
    });
    expect(decision.allow).toBe(false);
    if (decision.allow) return;
    expect(decision.code).toBe(SESSION_BOUND_ELSEWHERE);
    expect(decision.boundWorkspace).toBe("G:\\project\\cika");
  });

  it("accepts history that belongs to the requested workspace", () => {
    expect(decideSessionBinding({
      storedHistoryWorkspace: "d:/work/alpha", target,
    }).allow).toBe(true);
  });

  it("honours the explicit workspace-move opt-in only", () => {
    const conflicting = {
      existing: { workspace: "G:\\project\\cika", mode: "single", clientMode: "tline" },
      storedHistoryWorkspace: "G:\\project\\cika",
      target,
    };
    expect(decideSessionBinding(conflicting).allow).toBe(false);
    expect(decideSessionBinding({ ...conflicting, allowWorkspaceMove: true }).allow).toBe(true);
  });
});

describe("idle session harvesting", () => {
  const now = 10_000_000;
  const idleAgent = { isAgentRunning: () => false };
  const busyAgent = { isAgentRunning: () => true };

  it("harvests an idle interactive session after its idle window", () => {
    expect(isSessionHarvestable(
      { sessionId: "s1", agent: idleAgent, lastActiveTime: now - DEFAULT_IDLE_MS - 1 },
      { now, hasPendingWork: false },
    )).toBe(true);
    expect(isSessionHarvestable(
      { sessionId: "s1", agent: idleAgent, lastActiveTime: now - 1000 },
      { now, hasPendingWork: false },
    )).toBe(false);
  });

  it("gives a CLI session the longer grace period", () => {
    const lastActiveTime = now - DEFAULT_IDLE_MS - 1;
    expect(isSessionHarvestable(
      { sessionId: "s2", agent: idleAgent, lastActiveTime, isCliSession: true },
      { now, hasPendingWork: false },
    )).toBe(false);
    expect(isSessionHarvestable(
      { sessionId: "s2", agent: idleAgent, lastActiveTime: now - DEFAULT_CLI_IDLE_MS - 1, isCliSession: true },
      { now, hasPendingWork: false },
    )).toBe(true);
  });

  it("never harvests a running session or one awaiting a decision", () => {
    const stale = now - DEFAULT_IDLE_MS - 1;
    expect(isSessionHarvestable(
      { sessionId: "s3", agent: busyAgent, lastActiveTime: stale },
      { now, hasPendingWork: false },
    )).toBe(false);
    expect(isSessionHarvestable(
      { sessionId: "s3", agent: idleAgent, lastActiveTime: stale },
      { now, hasPendingWork: true },
    )).toBe(false);
  });
});

describe("explicit session release", () => {
  it("releases only an idle session with no pending decision", () => {
    expect(decideSessionRelease({ running: false, hasPendingWork: false }).allow).toBe(true);
    const running = decideSessionRelease({ running: true, hasPendingWork: false });
    expect(running.allow).toBe(false);
    if (running.allow) return;
    expect(running.statusCode).toBe(409);
    expect(running.code).toBe("SESSION_BUSY");
    const pending = decideSessionRelease({ running: false, hasPendingWork: true });
    expect(pending.allow).toBe(false);
    if (pending.allow) return;
    expect(pending.code).toBe("SESSION_BUSY");
  });
});
