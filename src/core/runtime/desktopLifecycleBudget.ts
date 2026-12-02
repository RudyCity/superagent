/**
 * One explicit wall-clock budget for the desktop lifecycle telemetry endpoint.
 *
 * The Tray waits 10s for `POST /api/desktop/lifecycle` and the Operator cockpit
 * drops telemetry after 10s. A regression (the 74-109s process-registry scan)
 * used to surface only as "Unavailable", so this budget makes the endpoint
 * report its own degradation instead of silently blowing past the client.
 */
export const DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS = 6_000;

export interface LifecycleTelemetryBudget {
  durationMs: number;
  budgetMs: number;
  exceeded: boolean;
  overByMs: number;
}

export function assessLifecycleTelemetry(durationMs: number): LifecycleTelemetryBudget {
  const measured = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : 0;
  return {
    durationMs: measured,
    budgetMs: DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS,
    exceeded: measured > DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS,
    overByMs: Math.max(0, measured - DESKTOP_LIFECYCLE_TELEMETRY_BUDGET_MS),
  };
}
