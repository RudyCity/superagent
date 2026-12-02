import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  getProcessSupervisor,
  getProcessRegistryMaintenanceStats,
  resetProcessSupervisorForTest,
  runProcessRegistryMaintenance,
  startProcessRegistryMaintenance,
  stopProcessRegistryMaintenance,
} from "../src/core/process/processSupervisor.js";
import { getRuntimeGeneration, type ProcessRecord } from "../src/core/process/processRegistry.js";

// No host process can hold this PID, so observeProcessId reports absence.
const ABSENT_PID = 2_147_483_000;

function makeRecord(patch: Partial<ProcessRecord> = {}): ProcessRecord {
  return {
    recordId: "sp_maint_record",
    pid: ABSENT_PID,
    parentPid: process.pid,
    creationIdentity: "win:638111111111111111",
    parentCreationIdentity: null,
    executable: "node.exe",
    sanitizedArgs: ["worker.js"],
    runtimeGeneration: getRuntimeGeneration(),
    ownership: { workspaceRoot: process.cwd() },
    component: "cli_bridge_delegate",
    launchIntent: "headless",
    state: "running",
    lifecycle: "job",
    cleanupPolicy: "terminate_with_owner",
    exitCode: null,
    signal: null,
    registeredAt: Date.now() - 60_000,
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    heartbeatAt: Date.now() - 60_000,
    ...patch,
  };
}

describe("Periodic process-registry maintenance", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sp-maint-test-"));
    resetProcessSupervisorForTest();
  });

  afterEach(async () => {
    resetProcessSupervisorForTest();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("retires dead prior-generation records outside Core startup", async () => {
    const supervisor = getProcessSupervisor({ storagePath: path.join(tmpDir, "reg.json") });
    await supervisor.initialize();
    supervisor.getRegistry().addRecord(makeRecord({
      recordId: "dead_at_runtime",
      runtimeGeneration: "gen_old_maintenance",
    }));

    const report = await runProcessRegistryMaintenance();

    expect(report?.terminalized).toBe(1);
    expect(supervisor.getRegistry().getRecord("dead_at_runtime")?.state).toBe("exited");
    const stats = getProcessRegistryMaintenanceStats();
    expect(stats.runs).toBe(1);
    expect(stats.lastTerminalized).toBe(1);
    expect(stats.terminalized).toBe(1);
    expect(stats.lastRunAt).not.toBeNull();
  });

  it("schedules, single-flights and stops the upkeep timer", async () => {
    getProcessSupervisor({ storagePath: path.join(tmpDir, "timer.json") });

    expect(getProcessRegistryMaintenanceStats().scheduled).toBe(false);
    startProcessRegistryMaintenance(60_000);
    startProcessRegistryMaintenance(60_000); // idempotent
    expect(getProcessRegistryMaintenanceStats().scheduled).toBe(true);

    // Concurrent invocations must not overlap registry writes.
    const [first, second] = await Promise.all([
      runProcessRegistryMaintenance(),
      runProcessRegistryMaintenance(),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);

    stopProcessRegistryMaintenance();
    expect(getProcessRegistryMaintenanceStats().scheduled).toBe(false);
  });

  it("clears the timer and counters when the supervisor is reset for tests", async () => {
    getProcessSupervisor({ storagePath: path.join(tmpDir, "reset.json") });
    startProcessRegistryMaintenance(60_000);
    await runProcessRegistryMaintenance();

    resetProcessSupervisorForTest();

    const stats = getProcessRegistryMaintenanceStats();
    expect(stats.scheduled).toBe(false);
    expect(stats.runs).toBe(0);
    expect(stats.terminalized).toBe(0);
    expect(stats.lastRunAt).toBeNull();
  });
});
