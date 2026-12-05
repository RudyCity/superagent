import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { normalizeProcessSession, ActiveProcessEntry } from "../src/core/mcp/processJournal.js";
import { getRootConfigDir } from "../src/core/config/paths.js";
import { Agent } from "../src/core/agent.js";
import { getProcessActivity, updateProcessActivity } from "../src/core/tools/state.js";

describe("Process Session Normalization and Subagent Isolation", () => {
  let journalPath: string;
  let originalJournalContent: string | null = null;

  beforeEach(() => {
    journalPath = path.join(getRootConfigDir(), "active-processes.json");
    if (fs.existsSync(journalPath)) {
      originalJournalContent = fs.readFileSync(journalPath, "utf-8");
    } else {
      originalJournalContent = null;
    }
  });

  afterEach(() => {
    if (originalJournalContent !== null) {
      fs.writeFileSync(journalPath, originalJournalContent, "utf-8");
    } else {
      try { fs.unlinkSync(journalPath); } catch {}
    }
  });

  it("normalizeProcessSession maps a subagent session to its parent sessionId", () => {
    const parentSessionId = "sess_1789654459216_4uvw40";
    const subagentSessionId = "sess_1789740500731_wr81wp";
    const parentDir = path.join(getRootConfigDir(), "history", "single", parentSessionId);
    fs.mkdirSync(path.join(parentDir, "subagents", subagentSessionId), { recursive: true });

    const entry: ActiveProcessEntry = {
      pid: 999999,
      mode: "single",
      workingDirectory: process.cwd(),
      startedAt: Date.now() - 10000,
      lastHeartbeat: Date.now(),
      isAgentRunning: false,
      currentTask: "Map the existing runtime integration contracts needed for Self-Dev Phases 2-4",
      sessionId: subagentSessionId,
    };

    try {
      const { entry: normalized, changed } = normalizeProcessSession(entry);

      expect(changed).toBe(true);
      expect(normalized.sessionId).toBe(parentSessionId);
    } finally {
      try { fs.rmSync(parentDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("normalizeProcessSession leaves root sessions untouched", () => {
    const rootSessionId = "sess_root_session_123";
    const entry: ActiveProcessEntry = {
      pid: 999998,
      mode: "single",
      workingDirectory: process.cwd(),
      startedAt: Date.now() - 10000,
      lastHeartbeat: Date.now(),
      isAgentRunning: false,
      currentTask: "Root session task",
      sessionId: rootSessionId,
    };

    const { entry: normalized, changed } = normalizeProcessSession(entry);

    expect(changed).toBe(false);
    expect(normalized.sessionId).toBe(rootSessionId);
    expect(normalized.currentTask).toBe("Root session task");
  });

  it("subagent tier agent does not overwrite root process activity", async () => {
    const originalActivity = getProcessActivity();
    updateProcessActivity({
      sessionId: "sess_main_cli_root",
      currentTask: "Root CLI Task",
      isAgentRunning: false,
      currentStatus: "Idle",
    });

    const subagent = new Agent(
      () => {},
      async () => true,
      async () => ""
    );
    subagent.tier = "subagent";
    subagent.sessionId = "sess_ephemeral_subagent";

    (subagent as any).updateRootProcessActivity({
      sessionId: "sess_ephemeral_subagent",
      currentTask: "Polluted Subagent Task",
      isAgentRunning: true,
      currentStatus: "Subagent Running",
    });

    const currentActivity = getProcessActivity();
    expect(currentActivity.sessionId).toBe("sess_main_cli_root");
    expect(currentActivity.currentTask).toBe("Root CLI Task");
    expect(currentActivity.isAgentRunning).toBe(false);

    updateProcessActivity(originalActivity);
  });
});
