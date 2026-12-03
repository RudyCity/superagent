import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import {
  ensureVisionDaemon,
  probeVisionDaemon,
  VISION_AUTOSTART_DISABLED_MSG,
} from "../src/core/runtime/visionDaemonWake.js";

const openServers: http.Server[] = [];

async function healthServer(payload: Record<string, unknown>, statusCode = 200) {
  const server = http.createServer((req, res) => {
    if (req.url !== "/health") {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.statusCode = statusCode;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(payload));
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port };
}

async function vacantPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("Vision daemon wake/status", () => {
  it("reports an asleep daemon and its idle-sleep policy", async () => {
    const { port } = await healthServer({
      status: "healthy",
      model_loaded: false,
      asleep: true,
      idle_seconds: 301,
      idle_unload_seconds: 300,
      idle_exit_seconds: 1800,
      managed: false,
    });

    await expect(probeVisionDaemon(port)).resolves.toEqual({
      healthy: true,
      reachable: true,
      asleep: true,
      modelLoaded: false,
      idleSeconds: 301,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
      managed: false,
    });
  });

  it("treats an idle shutdown as reachable but not healthy", async () => {
    const { port } = await healthServer({ status: "stopping", model_loaded: false });

    const status = await probeVisionDaemon(port);
    expect(status).toMatchObject({ reachable: true, healthy: false });
  });

  it("reports an absent daemon without throwing", async () => {
    const port = await vacantPort();

    await expect(probeVisionDaemon(port, 500)).resolves.toMatchObject({
      healthy: false,
      reachable: false,
      asleep: false,
    });
  });

  it("returns immediately for an already healthy daemon", async () => {
    const { port } = await healthServer({ status: "healthy", model_loaded: true });

    const startedAt = Date.now();
    await ensureVisionDaemon({ port });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it("fails closed instead of spawning when autostart is disabled", async () => {
    const port = await vacantPort();
    const previous = process.env.SUPERAGENT_VISION_AUTOSTART;
    process.env.SUPERAGENT_VISION_AUTOSTART = "0";
    try {
      await expect(ensureVisionDaemon({ port, timeoutMs: 2000 })).rejects.toThrow(
        VISION_AUTOSTART_DISABLED_MSG,
      );
    } finally {
      if (previous === undefined) delete process.env.SUPERAGENT_VISION_AUTOSTART;
      else process.env.SUPERAGENT_VISION_AUTOSTART = previous;
    }
  });
});
