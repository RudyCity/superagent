import { describe, expect, it } from "vitest";
import path from "node:path";
import { decideHistoryResumeForWorkspace, sessionIdFromHistoryPath } from "../src/core/agent/historyBinding.js";

describe("local history resume ownership", () => {
  it("reads the session ID from the history file name", () => {
    expect(sessionIdFromHistoryPath(path.join("C:", "cfg", "history", "single", "ws", "sess_1", "sess_1.json")))
      .toBe("sess_1");
  });

  it("allows a chat from the same workspace", () => {
    const decision = decideHistoryResumeForWorkspace({
      sessionId: "sess_1",
      storedWorkspace: "D:\\work\\alpha",
      targetWorkspace: "d:/WORK/alpha",
    });
    expect(decision.allow).toBe(true);
  });

  it("refuses to open another workspace's chat and names the owner", () => {
    const decision = decideHistoryResumeForWorkspace({
      sessionId: "sess_1",
      storedWorkspace: "G:\\project\\cika",
      targetWorkspace: "D:\\backup from pc asus\\Documents Development\\superagent",
    });
    expect(decision.allow).toBe(false);
    expect(decision.boundWorkspace).toBe("G:\\project\\cika");
    expect(decision.reason).toContain("G:\\project\\cika");
    expect(decision.reason).toContain("--allow-workspace-move");
  });

  it("allows a brand-new session with no stored workspace", () => {
    expect(decideHistoryResumeForWorkspace({
      sessionId: "sess_new", storedWorkspace: null, targetWorkspace: "D:\\work\\alpha",
    }).allow).toBe(true);
  });

  it("honours the explicit move opt-in for a renamed project", () => {
    const base = {
      sessionId: "sess_1",
      storedWorkspace: "D:\\old\\alpha",
      targetWorkspace: "D:\\new\\alpha",
    };
    expect(decideHistoryResumeForWorkspace(base).allow).toBe(false);
    expect(decideHistoryResumeForWorkspace({ ...base, allowWorkspaceMove: true }).allow).toBe(true);
  });
});
