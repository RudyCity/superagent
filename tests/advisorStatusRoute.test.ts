import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolated config root: this test writes advisor settings, never the real profile.
const isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-status-route-"));
process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;

const { handleServerRoute } = await import("../src/serverRoutes.js");
const { updateSettings } = await import("../src/core/config/jsonConfig.js");
const { clearAdvisorEvents } = await import("../src/core/advisorLogger.js");

interface Captured {
  status: number;
  data: any;
}

async function requestAdvisorStatus(): Promise<Captured | null> {
  const captured: Captured[] = [];
  const ctx = {
    sendJSON: (_res: unknown, status: number, data: any) => captured.push({ status, data }),
  } as any;
  const handled = await handleServerRoute(
    { method: "GET", headers: {} } as any,
    {} as any,
    "/api/advisor/status",
    new URL("http://127.0.0.1:7788/api/advisor/status"),
    ctx
  );
  expect(handled).toBe(true);
  return captured[0] ?? null;
}

describe("GET /api/advisor/status", () => {
  beforeEach(() => {
    process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;
    clearAdvisorEvents();
    updateSettings({
      advisorWarningThreshold: 3,
      advisorPauseThreshold: 5,
      advisorErrorThreshold: 5,
      advisorReadRepeatWindow: 6,
      advisorPatternMemory: true,
      enableAdvisor: true,
    });
  });

  afterAll(() => {
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
  });

  it("returns the live read repeat window together with the metrics", async () => {
    const response = await requestAdvisorStatus();
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(response!.data.success).toBe(true);

    expect(response!.data.config).toEqual({
      enabled: true,
      warnThreshold: 3,
      pauseThreshold: 5,
      errorThreshold: 5,
      readRepeatWindow: 6,
      adaptiveScaling: true,
      patternMemory: true,
    });

    expect(typeof response!.data.metrics.totalEvents).toBe("number");
    expect(typeof response!.data.metrics.repeatedWarnings).toBe("number");
    expect(response!.data.metrics).toHaveProperty("topLoopTools");
  });

  it("reflects a changed window without a restart", async () => {
    updateSettings({ advisorReadRepeatWindow: 2 });
    const response = await requestAdvisorStatus();
    expect(response!.data.config.readRepeatWindow).toBe(2);
  });
});
