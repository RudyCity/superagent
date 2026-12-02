import { describe, expect, it } from "vitest";
import {
  DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS,
  assessLifecycleTelemetry,
} from "../src/core/runtime/desktopLifecycleBudget.js";

describe("Desktop lifecycle telemetry budget", () => {
  it("stays under budget for a healthy inventory", () => {
    const assessment = assessLifecycleTelemetry(1_200);
    expect(assessment).toEqual({
      durationMs: 1_200,
      budgetMs: DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS,
      exceeded: false,
      overByMs: 0,
    });
  });

  it("flags the 74-109s process-registry regression instead of passing it through", () => {
    const assessment = assessLifecycleTelemetry(94_500);
    expect(assessment.exceeded).toBe(true);
    expect(assessment.overByMs).toBe(94_500 - DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS);
    // The budget must stay below the 10s Tray wait so the client sees the
    // degradation message rather than a bare timeout.
    expect(DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS).toBeLessThan(10_000);
  });

  it("treats missing or invalid timing evidence as zero rather than guessing", () => {
    expect(assessLifecycleTelemetry(Number.NaN).durationMs).toBe(0);
    expect(assessLifecycleTelemetry(-5).durationMs).toBe(0);
    expect(assessLifecycleTelemetry(Number.POSITIVE_INFINITY).durationMs).toBe(0);
    expect(assessLifecycleTelemetry(Number.NaN).overByMs).toBe(0);
  });
});
