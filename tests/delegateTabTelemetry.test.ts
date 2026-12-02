import { describe, expect, it } from "vitest";
import { projectDelegateTabTelemetry } from "../src/core/delegate/delegateStatusProjection.js";

describe("Delegate tab telemetry projection", () => {
  it("counts only verified, unique client/tab leases", () => {
    const telemetry = projectDelegateTabTelemetry({
      observedAt: 1_800_000_000_000,
      sessionsStatus: "known",
      sessions: [
        { clientId: "client_aaaaaaaa", tabId: 12 },
        { clientId: "client_aaaaaaaa", tabId: 12 },
        { clientId: "client_aaaaaaaa", tabId: 13 },
        { clientId: "client_bbbbbbbb", tabId: 12 },
      ],
    });

    expect(telemetry).toEqual({
      state: "verified",
      tabs: 3,
      sessions: 4,
      observedAt: 1_800_000_000_000,
    });
  });

  it("never invents a tab count from an unknown or malformed projection", () => {
    const unknown = projectDelegateTabTelemetry({
      observedAt: 1_800_000_000_000,
      sessionsStatus: "unknown",
      sessions: [{ clientId: "client_aaaaaaaa", tabId: 12 }],
    });
    expect(unknown.state).toBe("unavailable");
    expect(unknown.tabs).toBeNull();
    expect(unknown.sessions).toBeNull();

    const malformed = projectDelegateTabTelemetry({
      observedAt: 0,
      sessionsStatus: "known",
      sessions: [
        { clientId: "bad id", tabId: 5 },
        { clientId: "client_aaaaaaaa", tabId: 0 },
        { clientId: "client_aaaaaaaa", tabId: -3 },
      ],
    });
    expect(malformed.state).toBe("verified");
    expect(malformed.tabs).toBe(0);
    expect(malformed.sessions).toBe(0);
    expect(malformed.observedAt).toBeGreaterThan(0);
  });
});
