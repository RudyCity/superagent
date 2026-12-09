import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  normalizeProcessSession,
  registerCurrentProcess,
  resolveRootSessionId,
  type ActiveProcessEntry,
} from "../src/core/mcp/processJournal.js";
import { updateProcessActivity } from "../src/core/tools/state.js";
import { getRootConfigDir } from "../src/core/config/paths.js";

// The journal heartbeat runs every 2s for the whole CLI lifetime. Resolving a
// session's parent used to walk every history directory with a synchronous
// stat on each tick, which is a measurable CPU cost on Windows. These tests
// pin the two properties that make the idle heartbeat cheap: the lookup is
// cached per session id, and foreign journal rows are never re-resolved.
describe("process journal idle cost", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a session's parent at most once per cache window", () => {
    const sessionId = "sess_idle_cost_root_1";
    const existsSync = vi.spyOn(fs, "existsSync");

    resolveRootSessionId(sessionId);
    const scansAfterFirst = existsSync.mock.calls.length;
    expect(scansAfterFirst).toBeGreaterThan(0);

    resolveRootSessionId(sessionId);
    resolveRootSessionId(sessionId);
    expect(existsSync.mock.calls.length).toBe(scansAfterFirst);
  });

  it("keeps a positive subagent mapping in the cache", () => {
    const parentSessionId = "sess_idle_cost_parent";
    const subagentSessionId = "sess_idle_cost_subagent";
    const parentDir = path.join(getRootConfigDir(), "history", "single", parentSessionId);
    fs.mkdirSync(path.join(parentDir, "subagents", subagentSessionId), { recursive: true });

    try {
      expect(resolveRootSessionId(subagentSessionId)).toBe(parentSessionId);
      const existsSync = vi.spyOn(fs, "existsSync");
      expect(resolveRootSessionId(subagentSessionId)).toBe(parentSessionId);
      expect(existsSync.mock.calls.length).toBe(0);
    } finally {
      try {
        fs.rmSync(parentDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("does not touch the filesystem when parent resolution is disabled", () => {
    const entry: ActiveProcessEntry = {
      pid: 999997,
      mode: "single",
      workingDirectory: process.cwd(),
      startedAt: Date.now() - 10_000,
      lastHeartbeat: Date.now(),
      sessionId: "sess_idle_cost_foreign",
    };

    const existsSync = vi.spyOn(fs, "existsSync");
    const { entry: normalized, changed } = normalizeProcessSession(entry, false);

    expect(existsSync.mock.calls.length).toBe(0);
    expect(changed).toBe(false);
    expect(normalized.sessionId).toBe("sess_idle_cost_foreign");
  });

  it("coalesces an activity burst into a single journal write", async () => {
    const write = vi.spyOn(fs, "writeFileSync");
    registerCurrentProcess("single");
    write.mockClear();

    // A streaming turn emits dozens of activity updates per second. Each used
    // to reload and rewrite the whole journal synchronously.
    for (let i = 0; i < 50; i++) {
      updateProcessActivity({ currentStatus: `burst-${i}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const journalWrites = write.mock.calls.filter(([target]) =>
      String(target).endsWith("active-processes.json")
    );
    expect(journalWrites.length).toBeGreaterThanOrEqual(1);
    expect(journalWrites.length).toBeLessThanOrEqual(2);
  });
});
