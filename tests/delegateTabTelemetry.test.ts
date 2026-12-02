import { describe, expect, it } from "vitest";
import { projectDelegateTabTelemetry } from "../src/core/delegate/delegateStatusProjection.js";

const NOW = 1_800_000_100_000;

describe("Delegate tab telemetry projection", () => {
  it("counts only verified, unique client/tab leases", () => {
    const telemetry = projectDelegateTabTelemetry({
      observedAt: NOW - 4_000,
      sessionsStatus: "known",
      sessions: [
        { clientId: "client_aaaaaaaa", tabId: 12 },
        { clientId: "client_aaaaaaaa", tabId: 12 },
        { clientId: "client_aaaaaaaa", tabId: 13 },
        { clientId: "client_bbbbbbbb", tabId: 12 },
      ],
    }, NOW);

    expect(telemetry).toEqual({
      state: "verified",
      tabs: 3,
      sessions: 4,
      observedAt: NOW - 4_000,
      observedAgeMs: 4_000,
    });
  });

  it("never invents a tab count from an unknown or malformed projection", () => {
    const unknown = projectDelegateTabTelemetry({
      observedAt: NOW - 1_000,
      sessionsStatus: "unknown",
      sessions: [{ clientId: "client_aaaaaaaa", tabId: 12 }],
    }, NOW);
    expect(unknown.state).toBe("unavailable");
    expect(unknown.tabs).toBeNull();
    expect(unknown.sessions).toBeNull();
    expect(unknown.observedAgeMs).toBe(1_000);

    const malformed = projectDelegateTabTelemetry({
      observedAt: 0,
      sessionsStatus: "known",
      sessions: [
        { clientId: "bad id", tabId: 5 },
        { clientId: "client_aaaaaaaa", tabId: 0 },
        { clientId: "client_aaaaaaaa", tabId: -3 },
      ],
    }, NOW);
    expect(malformed.state).toBe("verified");
    expect(malformed.tabs).toBe(0);
    expect(malformed.sessions).toBe(0);
    expect(malformed.observedAt).toBe(NOW);
    expect(malformed.observedAgeMs).toBe(0);
  });

  it("flags a sample whose timestamp is in the future as zero age, never negative", () => {
    const telemetry = projectDelegateTabTelemetry({
      observedAt: NOW + 30_000,
      sessionsStatus: "known",
      sessions: [],
    }, NOW);
    expect(telemetry.observedAgeMs).toBe(0);
    expect(telemetry.tabs).toBe(0);
  });
});
