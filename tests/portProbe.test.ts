import { describe, it, expect } from "vitest";
import http from "http";
import { isPortInUse } from "../src/core/runtime/portProbe.js";

async function listenOnEphemeralPort(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, port };
}

describe("isPortInUse", () => {
  it("reports a bound loopback port as in use", async () => {
    const { server, port } = await listenOnEphemeralPort();
    try {
      expect(await isPortInUse(port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports a released port as free", async () => {
    const { server, port } = await listenOnEphemeralPort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await isPortInUse(port)).toBe(false);
  });
});
