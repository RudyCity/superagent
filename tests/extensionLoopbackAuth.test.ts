import { describe, expect, it } from "vitest";
import { isRequestAuthorized, isLocalExtensionRequest, ensureServerAuthToken } from "../src/core/utils/serverSecurity.js";
import { handleServerRoute } from "../src/serverRoutes.js";

const EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

function fakeRequest(overrides: { method?: string; remoteAddress?: string; origin?: string; clientMode?: string; token?: string }) {
  const headers: Record<string, string> = {};
  if (overrides.origin) headers.origin = overrides.origin;
  if (overrides.clientMode) headers["x-client-mode"] = overrides.clientMode;
  if (overrides.token) headers.authorization = `Bearer ${overrides.token}`;
  return {
    method: overrides.method || "GET",
    socket: { remoteAddress: overrides.remoteAddress || "127.0.0.1" },
    headers,
  } as any;
}

describe("local chrome extension authorization", () => {
  it("accepts a loopback extension request without a bearer token", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      origin: EXTENSION_ORIGIN,
      clientMode: "chrome-extension",
    });
    expect(isLocalExtensionRequest(req)).toBe(true);
    expect(isRequestAuthorized(req)).toBe(true);
  });

  it("rejects everything that is not a loopback extension request", () => {
    const cases = [
      fakeRequest({ remoteAddress: "10.0.0.5", origin: EXTENSION_ORIGIN, clientMode: "chrome-extension" }),
      fakeRequest({ origin: EXTENSION_ORIGIN, clientMode: "chrome-extension" }) /* loopback */,
      fakeRequest({ remoteAddress: "127.0.0.1", origin: "https://evil.example", clientMode: "chrome-extension" }),
      fakeRequest({ remoteAddress: "127.0.0.1", origin: EXTENSION_ORIGIN, clientMode: "tline" }),
      fakeRequest({ remoteAddress: "127.0.0.1" }),
    ];
    // The second case is loopback, so only the mode/origin gates matter there.
    expect(isLocalExtensionRequest(cases[1])).toBe(true);
    for (const req of [cases[0], cases[2], cases[3], cases[4]]) {
      expect(isLocalExtensionRequest(req)).toBe(false);
      expect(isRequestAuthorized(req)).toBe(false);
    }
  });

  it("still requires the bearer token for CLI and desktop clients", () => {
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      origin: "http://localhost:3000",
      clientMode: "tline",
    });
    expect(isRequestAuthorized(req)).toBe(false);
  });

  it("bootstraps the bearer token for POST and GET from a loopback extension origin", async () => {
    const calls: Array<{ status: number; data: any }> = [];
    const sendJSON = (_res: any, status: number, data: any) => {
      calls.push({ status, data });
    };
    const ctx: any = { sendJSON, readBody: async () => "" };
    const url = new URL("http://localhost:7888/api/auth/extension-token");

    for (const method of ["POST", "GET"]) {
      const req = fakeRequest({
        method,
        remoteAddress: "127.0.0.1",
        origin: EXTENSION_ORIGIN,
        clientMode: "chrome-extension",
      });
      const handled = await handleServerRoute(req, {} as any, "/api/auth/extension-token", url, ctx);
      expect(handled).toBe(true);
    }

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ status: 200, data: { token: ensureServerAuthToken() } });
    expect(calls[1]).toEqual({ status: 200, data: { token: ensureServerAuthToken() } });
  });

  it("rejects extension-token bootstrap when Origin is missing or non-extension", async () => {
    const calls: Array<{ status: number; data: any }> = [];
    const sendJSON = (_res: any, status: number, data: any) => {
      calls.push({ status, data });
    };
    const ctx: any = { sendJSON, readBody: async () => "" };
    const url = new URL("http://localhost:7888/api/auth/extension-token");

    for (const origin of [undefined, "http://localhost:3000", "https://evil.example"]) {
      const req = fakeRequest({
        method: "POST",
        remoteAddress: "127.0.0.1",
        origin,
        clientMode: "chrome-extension",
      });
      const handled = await handleServerRoute(req, {} as any, "/api/auth/extension-token", url, ctx);
      expect(handled).toBe(true);
    }

    expect(calls.every((c) => c.status === 403)).toBe(true);
  });
});
