import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import { getVisionModelStatus } from "../src/core/runtime/visionModelApi.js";

const servers: http.Server[] = [];
const originalPort = process.env.SUPERAGENT_VISION_PORT;

async function healthServer(payload: Record<string, unknown>) {
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === "/health" ? 200 : 404;
    res.setHeader("content-type", "application/json");
    res.end(req.url === "/health" ? JSON.stringify(payload) : "{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

async function vacantPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

afterEach(async () => {
  if (originalPort === undefined) delete process.env.SUPERAGENT_VISION_PORT;
  else process.env.SUPERAGENT_VISION_PORT = originalPort;
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("Vision model status payload", () => {
  it("exposes the daemon's idle-sleep policy to the side panel", async () => {
    const port = await healthServer({
      status: "healthy",
      model_loaded: false,
      asleep: true,
      idle_seconds: 421,
      idle_unload_seconds: 300,
      idle_exit_seconds: 1800,
      managed: false,
    });
    process.env.SUPERAGENT_VISION_PORT = String(port);

    const status = await getVisionModelStatus();
    expect(status).toMatchObject({
      daemonHealthy: true,
      daemonAsleep: true,
      idleSeconds: 421,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
      daemonManaged: false,
    });
  });

  it("reports a stopped daemon with nulled live counters", async () => {
    process.env.SUPERAGENT_VISION_PORT = String(await vacantPort());

    const status = await getVisionModelStatus();
    expect(status.daemonHealthy).toBe(false);
    expect(status.daemonAsleep).toBe(false);
    expect(status.idleSeconds).toBeNull();
    expect(status.idleUnloadSeconds).toBeNull();
    expect(status.idleExitSeconds).toBeNull();
  });
});
