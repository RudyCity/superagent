/**
 * Plugin-contributed HTTP routes and declarative UI manifests.
 *
 * Exercises the Core route table (`handleServerRoute`) without starting the
 * HTTP listener, plus the registry/invoker contract the server dispatches to.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleServerRoute } from "../../src/serverRoutes.js";
import { invokePluginHttpRoute, pluginHttpRegistry } from "../../src/core/plugins/httpRoutes.js";
import { pluginUiRegistry } from "../../src/core/plugins/uiRegistry.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest, type PluginManifest } from "../../src/core/plugins/manifest.js";
import { resetPluginModules } from "../../src/core/plugins/inProcess.js";
import { ensureServerAuthToken } from "../../src/core/utils/serverSecurity.js";
import { signWebhookPayload, setWebhookSecret } from "../../src/core/plugins/webhookAuth.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";

const PLUGIN_ID = "demo";

const HANDLER_SOURCE = [
  "export async function handleHttp(envelope) {",
  "  const args = envelope.args || {};",
  "  if (args.body && args.body.mode === 'fail') throw new Error('fixture handler failed');",
  "  return {",
  "    status: 201,",
  "    body: {",
  "      plugin: envelope.plugin,",
  "      contribution: envelope.contribution.id,",
  "      method: args.method,",
  "      path: args.path,",
  "      query: args.query,",
  "      body: args.body,",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

const PLUGIN_MANIFEST = {
  $schema: PLUGIN_SCHEMA_V2,
  id: PLUGIN_ID,
  name: "Demo",
  version: "1.0.0",
  description: "HTTP route and UI manifest fixture.",
  kind: ["http", "ui"],
  engine: { superagent: ">=1.0.0", runtime: "bun", entry: "index.mjs" },
  permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
  contributes: {
    http: [
      { id: "echo", method: "POST", path: "echo", auth: "operator", run: { import: "handleHttp" } },
      { id: "webhook", method: "POST", path: "hook", auth: "public", allowUnsignedLoopback: true, run: { import: "handleHttp" } },
    ],
    ui: [
      {
        id: "panel",
        slot: "settings.panel",
        title: "Demo Panels",
        view: { kind: "list", items: [] },
      },
    ],
  },
};

let tempDir: string;
let pluginDir: string;
let manifest: PluginManifest;

interface Captured {
  status?: number;
  body?: any;
}

function makeCtx() {
  const captured: Captured = {};
  const ctx = {
    sendJSON: (_res: unknown, status: number, body: unknown) => {
      captured.status = status;
      captured.body = body;
    },
    readBody: async (req: any) => req.body ?? "",
  } as any;
  return { captured, ctx };
}

async function call(
  method: string,
  pathname: string,
  options: { body?: string; headers?: Record<string, string>; remoteAddress?: string; search?: string } = {},
) {
  const { captured, ctx } = makeCtx();
  const req = {
    method,
    headers: { host: "127.0.0.1:7788", ...(options.headers || {}) },
    socket: { remoteAddress: options.remoteAddress ?? "127.0.0.1", localPort: 7788 },
    body: options.body,
  } as any;
  const url = new URL(`http://127.0.0.1:7788${pathname}${options.search || ""}`);
  const handled = await handleServerRoute(req, {} as any, pathname, url, ctx);
  return { handled, captured };
}

function operatorHeaders(): Record<string, string> {
  return { "x-auth-token": ensureServerAuthToken() };
}

describe("plugin-contributed HTTP routes", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-http-"));
    pluginDir = path.join(tempDir, "plugins", PLUGIN_ID);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(PLUGIN_MANIFEST, null, 2));
    fs.writeFileSync(path.join(pluginDir, "index.mjs"), HANDLER_SOURCE);

    const read = readPluginManifest(pluginDir, PLUGIN_ID);
    if (!read.manifest) throw new Error(`invalid fixture manifest: ${JSON.stringify(read.issues)}`);
    manifest = read.manifest;

    const issues = [...read.issues];
    for (const route of manifest.http) {
      const registered = pluginHttpRegistry.register(
        {
          id: route.id,
          method: route.method,
          path: route.path,
          auth: route.auth,
          verify: route.verify,
          allowUnsignedLoopback: route.allowUnsignedLoopback,
          maxBodyBytes: route.maxBodyBytes,
          pluginId: manifest.id,
          dir: manifest.dir,
          manifest,
          run: route.run,
        },
        issues,
      );
      expect(registered).toEqual({ ok: true });
    }
    pluginUiRegistry.register(manifest);
  });

  afterEach(() => {
    pluginHttpRegistry.reset();
    pluginUiRegistry.reset();
    resetPluginModules();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Windows may keep an imported module mapped briefly; the temp dir is disposable.
    }
  });

  it("matches only the exact `/api/plugin/<id>/<path>` prefix", () => {
    const exact = pluginHttpRegistry.match("POST", "/api/plugin/demo/echo");
    expect(exact?.definition.pluginId).toBe(PLUGIN_ID);
    expect(exact?.definition.id).toBe("echo");
    expect(exact?.relativePath).toBe("/");

    expect(pluginHttpRegistry.match("POST", "/api/plugin/demo/echo/")?.relativePath).toBe("/");
    expect(pluginHttpRegistry.match("POST", "/api/plugin/demo/echo/nested")?.relativePath).toBe("/nested");

    // Sibling prefixes and the plural management namespace never match.
    expect(pluginHttpRegistry.match("POST", "/api/plugin/demo/echofoo")).toBeUndefined();
    expect(pluginHttpRegistry.match("POST", "/api/plugin/demo-two/echo")).toBeUndefined();
    expect(pluginHttpRegistry.match("GET", "/api/plugin/demo/echo")).toBeUndefined();
    expect(pluginHttpRegistry.match("GET", "/api/plugins")).toBeUndefined();
    expect(pluginHttpRegistry.match("GET", "/api/plugins/demo/ui")).toBeUndefined();
  });

  it("invokes the plugin module and forwards its { status, body } result", async () => {
    const match = pluginHttpRegistry.match("POST", "/api/plugin/demo/echo");
    expect(match).toBeDefined();

    const result = await invokePluginHttpRoute(match!, {
      method: "POST",
      query: { q: "1" },
      body: { hello: "world" },
      headers: {},
    });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      plugin: PLUGIN_ID,
      contribution: "echo",
      method: "POST",
      path: "/",
      query: { q: "1" },
      body: { hello: "world" },
    });
  });

  it("rejects an operator route without the operator credential", async () => {
    const { handled, captured } = await call("POST", "/api/plugin/demo/echo", {
      body: JSON.stringify({ hello: "world" }),
    });
    expect(handled).toBe(true);
    expect(captured.status).toBe(401);
    expect(captured.body).toMatchObject({ success: false });
  });

  it("dispatches an authenticated operator route through the Core route table", async () => {
    const { handled, captured } = await call("POST", "/api/plugin/demo/echo", {
      body: JSON.stringify({ hello: "world" }),
      headers: operatorHeaders(),
      search: "?q=42",
    });
    expect(handled).toBe(true);
    expect(captured.status).toBe(201);
    expect(captured.body).toMatchObject({
      plugin: PLUGIN_ID,
      contribution: "echo",
      method: "POST",
      path: "/",
      query: { q: "42" },
      body: { hello: "world" },
    });
  });

  it("allows a loopback public POST webhook without the operator credential", async () => {
    const { handled, captured } = await call("POST", "/api/plugin/demo/hook", {
      body: JSON.stringify({ event: "ping" }),
    });
    expect(handled).toBe(true);
    expect(captured.status).toBe(201);
    expect(captured.body).toMatchObject({ contribution: "webhook", body: { event: "ping" } });
  });

  it("rejects an unsigned public webhook from a non-loopback peer", async () => {
    const remote = await call("POST", "/api/plugin/demo/hook", {
      body: "{}",
      remoteAddress: "10.1.2.3",
    });
    expect(remote.captured.status).toBe(401);
    expect(remote.captured.body).toMatchObject({ success: false, error: "Invalid webhook authentication", reason: "no_secret" });

    const browser = await call("POST", "/api/plugin/demo/hook", {
      body: "{}",
      headers: { origin: "http://127.0.0.1:54681" },
    });
    expect(browser.captured.status).toBe(403);

    const proxied = await call("POST", "/api/plugin/demo/hook", {
      body: "{}",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(proxied.captured.status).toBe(401);
  });

  it("accepts a signed public webhook from an external peer", async () => {
    const previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempDir, "webhook-config");
    try {
      clearModelConfigCache();
      setWebhookSecret(PLUGIN_ID, "s3cret");
      const raw = JSON.stringify({ event: "signed" });
      const timestamp = String(Date.now());
      const signature = signWebhookPayload("s3cret", timestamp, raw);

      const accepted = await call("POST", "/api/plugin/demo/hook", {
        body: raw,
        remoteAddress: "203.0.113.5",
        headers: { "x-superagent-signature": signature, "x-superagent-timestamp": timestamp },
      });
      expect(accepted.captured.status).toBe(201);
      expect(accepted.captured.body).toMatchObject({ contribution: "webhook", body: { event: "signed" } });

      const staleTimestamp = String(Date.now() - 10 * 60 * 1000);
      const stale = await call("POST", "/api/plugin/demo/hook", {
        body: raw,
        remoteAddress: "203.0.113.5",
        headers: {
          "x-superagent-signature": signWebhookPayload("s3cret", staleTimestamp, raw),
          "x-superagent-timestamp": staleTimestamp,
        },
      });
      expect(stale.captured.status).toBe(401);
      expect(stale.captured.body).toMatchObject({ reason: "bad_timestamp" });

      const tampered = await call("POST", "/api/plugin/demo/hook", {
        body: raw + " ",
        remoteAddress: "203.0.113.5",
        headers: { "x-superagent-signature": signature, "x-superagent-timestamp": timestamp },
      });
      expect(tampered.captured.status).toBe(401);
      expect(tampered.captured.body).toMatchObject({ reason: "bad_signature" });
    } finally {
      setWebhookSecret(PLUGIN_ID, null);
      if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
      clearModelConfigCache();
    }
  });

  it("returns 400 for an unparsable JSON body and 502 for a handler failure", async () => {
    const invalid = await call("POST", "/api/plugin/demo/echo", {
      body: "not-json",
      headers: operatorHeaders(),
    });
    expect(invalid.captured.status).toBe(400);

    const failed = await call("POST", "/api/plugin/demo/echo", {
      body: JSON.stringify({ mode: "fail" }),
      headers: operatorHeaders(),
    });
    expect(failed.captured.status).toBe(502);
    expect(failed.captured.body).toMatchObject({ success: false, plugin: PLUGIN_ID });
  });

  it("returns 404 for an unknown plugin route", async () => {
    const { handled, captured } = await call("POST", "/api/plugin/demo/missing", {
      body: "{}",
      headers: operatorHeaders(),
    });
    expect(handled).toBe(true);
    expect(captured.status).toBe(404);
  });

  it("serves GET /api/plugins/:id/ui with the plugin's declarative views", async () => {
    const { handled, captured } = await call("GET", `/api/plugins/${PLUGIN_ID}/ui`);
    expect(handled).toBe(true);
    expect(captured.status).toBe(200);
    expect(captured.body).toEqual({
      success: true,
      views: [
        {
          pluginId: PLUGIN_ID,
          id: "panel",
          slot: "settings.panel",
          title: "Demo Panels",
          view: { kind: "list", items: [] },
        },
      ],
    });

    const unknown = await call("GET", "/api/plugins/unknown-plugin/ui");
    expect(unknown.captured.status).toBe(200);
    expect(unknown.captured.body).toEqual({ success: true, views: [] });
  });
});
