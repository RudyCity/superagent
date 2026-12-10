import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "fs";
import { registerCurrentProcess } from "../src/core/mcp/processJournal.js";
import { updateProcessActivity } from "../src/core/tools/state.js";

// The journal heartbeat ticks every 2s for the whole process lifetime, and
// lastHeartbeat changes on every tick, so the identical-payload dedup in
// saveActiveProcesses can never skip an idle write. Readers only drop rows
// silent for >20s, so idle ticks with an unchanged payload now skip the
// load+write and only persist every 5th tick (~10s). Activity-triggered
// updates always write immediately.
describe("process journal idle heartbeat", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips journal writes on unchanged idle ticks and writes on activity", async () => {
    vi.useFakeTimers();
    const write = vi.spyOn(fs, "writeFileSync");
    registerCurrentProcess("single");
    write.mockClear();

    await vi.advanceTimersByTimeAsync(6000); // heartbeat ticks at 2s, 4s, 6s — all idle-identical
    const idleWrites = write.mock.calls.filter(([target]) =>
      String(target).endsWith("active-processes.json")
    );
    expect(idleWrites.length).toBe(0);

    updateProcessActivity({ currentStatus: "heartbeat-test-wake" });
    await vi.advanceTimersByTimeAsync(1200);
    const afterWrites = write.mock.calls.filter(([target]) =>
      String(target).endsWith("active-processes.json")
    );
    expect(afterWrites.length).toBeGreaterThanOrEqual(1);
  }, 20_000);
});
