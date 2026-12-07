/**
 * Real-HTTP end-to-end coverage for plugin-contributed webhook routes.
 *
 * Every other plugin webhook suite fakes the IncomingMessage and calls
 * `handleServerRoute` directly. That cannot cover:
 *   - the bearer-gate exemption for `POST /api/plugin/*` in `src/server.ts`,
 *   - the real `readBody` (decode-once UTF-8 across split TCP chunks),
 *   - the dispatch guards (413 cap, browser-origin refusal) that only run after
 *     a real body was buffered,
 *   - the per-plugin/per-peer rate limit over a real socket.
 *
 * This file starts the actual Core HTTP listener in-process on a free loopback
 * port, registers a temp fixture plugin the same way `pluginHttp.test.ts` does,
 * and drives everything over real `http.request` sockets.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ManifestIssue, PluginManifest } from "../../src/core/plugins/manifest.js";

type ServerModule = typeof import("../../src/server.js");
type SecurityModule = typeof import("../../src/core/utils/serverSecurity.js");
type HttpRoutesModule = typeof import("../../src/core/plugins/httpRoutes.js");
type InProcessModule = typeof import("../../src/core/plugins/inProcess.js");
type ManifestModule = typeof import("../../src/core/plugins/manifest.js");
type WebhookAuthModule = typeof import("../../src/core/plugins/webhookAuth.js");

const PLUGIN_ID = "e2e-hook";
const FLOOD_PLUGIN_ID = "e2e-flood";
const SIGNED_PATH = `/api/plugin/${PLUGIN_ID}/signed`;
const VENDOR_PATH = `/api/plugin/${PLUGIN_ID}/vendor`;
const LOOPBACK_PATH = `/api/plugin/${PLUGIN_ID}/loopback`;
const OPERATOR_PATH = `/api/plugin/${PLUGIN_ID}/operator`;
const FLOOD_PATH = `/api/plugin/${FLOOD_PLUGIN_ID}/hook`;
const SIGNED_MAX_BODY_BYTES = 1024;
const WEBHOOK_SECRET = "e2e-webhook-secret-0123456789abcdef";
const VENDOR_SECRET = "e2e-vendor-secret-fedcba9876543210";
const RATE_LIMIT_PER_WINDOW = 60;
const MULTI_BYTE_MESSAGE = "日本語のチャンク分割テスト";

/** Fixture module shared by both temp plugins; written as plain ESM to disk. */
const HANDLER_SOURCE = [
  'import { createHmac, timingSafeEqual } from "node:crypto";',
  "",
  "function headerValue(headers, name) {",
  "  for (const [key, value] of Object.entries(headers || {})) {",
  "    if (key.toLowerCase() !== name) continue;",
  "    const first = Array.isArray(value) ? value[0] : value;",
  '    return typeof first === "string" ? first.trim() : "";',
  "  }",
  '  return "";',
  "}",
  "",
  "function contributionId(envelope) {",
  '  return envelope.contribution ? envelope.contribution.id : "";',
  "}",
  "",
  "export async function handleCore(envelope) {",
  "  const args = envelope.args || {};",
  '  const rawBody = typeof args.rawBody === "string" ? args.rawBody : "";',
  "  return {",
  "    status: 201,",
  "    body: {",
  '      handledBy: "core",',
  "      plugin: envelope.plugin,",
  "      contribution: contributionId(envelope),",
  "      method: args.method,",
  "      rawBody,",
  '      rawBytes: Buffer.byteLength(rawBody, "utf8"),',
  "      parsed: args.body,",
  "    },",
  "  };",
  "}",
  "",
  "export async function handleVendor(envelope) {",
  "  const args = envelope.args || {};",
  '  const rawBody = typeof args.rawBody === "string" ? args.rawBody : "";',
  "  const config = envelope.config || {};",
  '  const secret = typeof config.vendorSecret === "string" ? config.vendorSecret : "";',
  '  const signature = headerValue(args.headers, "x-vendor-signature");',
  '  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");',
  '  const provided = Buffer.from(signature, "utf8");',
  '  const wanted = Buffer.from(expected, "utf8");',
  "  const verified = provided.length === wanted.length && timingSafeEqual(provided, wanted);",
  "  if (!verified) {",
  '    return { status: 401, body: { handledBy: "plugin", error: "VENDOR_SIGNATURE_INVALID" } };',
  "  }",
  "  return {",
  "    status: 202,",
  "    body: {",
  '      handledBy: "plugin",',
  "      plugin: envelope.plugin,",
  "      contribution: contributionId(envelope),",
  "      rawBody,",
  '      rawBytes: Buffer.byteLength(rawBody, "utf8"),',
  "      parsed: args.body,",
  "    },",
  "  };",
  "}",
  "",
  "export async function handleOperator(envelope) {",
  "  return {",
  "    status: 200,",
  "    body: {",
  '      handledBy: "operator",',
  "      plugin: envelope.plugin,",
  "      contribution: contributionId(envelope),",
  "      ok: true,",
  "    },",
  "  };",
  "}",
  "",
].join("\n");

let server: http.Server | null = null;
let port = 0;
let tempRoot = "";
let configDir = "";
let previousConfigDir: string | undefined;
let authToken = "";
let serverInfo: { port?: number; pid?: number; authToken?: string } = {};

let runServer: ServerModule["runServer"];
let ensureServerAuthToken: SecurityModule["ensureServerAuthToken"];
let pluginHttpRegistry: HttpRoutesModule["pluginHttpRegistry"];
let resetPluginModules: InProcessModule["resetPluginModules"];
let readPluginManifest: ManifestModule["readPluginManifest"];
let signWebhookPayload: WebhookAuthModule["signWebhookPayload"];
let setWebhookSecret: WebhookAuthModule["setWebhookSecret"];
let resetWebhookRateLimits: WebhookAuthModule["resetWebhookRateLimits"];

interface RawResponse {
  status: number;
  body: any;
  raw: string;
  headers: http.IncomingHttpHeaders;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const candidate = typeof address === "object" && address ? address.port : 0;
      probe.close(() => {
        if (candidate > 0) resolve(candidate);
        else reject(new Error("could not allocate a free loopback port"));
      });
    });
  });
}

/**
 * One real HTTP request. With `splitAfterByte` the client sends the body in two
 * writes with a short pause (chunked transfer encoding), which lets a test split
 * a multi-byte UTF-8 character across TCP data events.
 */
function httpRequest(
  pathname: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    splitAfterByte?: number;
  } = {},
): Promise<RawResponse> {
  const payload = options.body === undefined ? undefined : Buffer.from(options.body, "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: options.method ?? "POST",
        agent: false,
        headers: {
          ...(payload ? { "content-type": "application/json" } : {}),
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let body: any = null;
          if (raw) {
            try {
              body = JSON.parse(raw);
            } catch {
              body = raw;
            }
          }
          resolve({ status: res.statusCode ?? 0, body, raw, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    if (!payload) {
      req.end();
      return;
    }
    if (options.splitAfterByte === undefined) {
      req.end(payload);
      return;
    }
    req.write(payload.subarray(0, options.splitAfterByte));
    setTimeout(() => {
      if (req.destroyed) return;
      req.write(payload.subarray(options.splitAfterByte));
      req.end();
    }, 40);
  });
}

/**
 * Send only a prefix of a declared-large body, then wait for the reply.
 *
 * The request is deliberately never ended. An implementation that buffers the
 * whole body before enforcing `maxBodyBytes` cannot answer until every declared
 * byte arrives, so a 413 here proves the route cap rejected mid-stream instead
 * of after allocating up to the global 32 MiB buffer.
 */
function httpRequestPrefixOnly(
  pathname: string,
  options: { headers?: Record<string, string>; declaredBytes: number; prefix: Buffer; timeoutMs?: number },
): Promise<RawResponse> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": String(options.declaredBytes),
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let body: any = null;
          if (raw) {
            try {
              body = JSON.parse(raw);
            } catch {
              body = raw;
            }
          }
          settle(() => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, body, raw, headers: res.headers });
          });
        });
        res.on("error", (error) => settle(() => reject(error)));
      },
    );
    timer = setTimeout(() => {
      settle(() => {
        req.destroy();
        reject(
          new Error(
            `no response after ${timeoutMs}ms with ${options.declaredBytes - options.prefix.length} declared body bytes still unsent`,
          ),
        );
      });
    }, timeoutMs);
    req.on("error", (error) => settle(() => reject(error)));
    req.write(options.prefix);
    // Deliberately no req.end(): the rest of the declared body is never sent.
  });
}

function signedHeaders(rawBody: string): Record<string, string> {
  const timestamp = String(Date.now());
  return {
    "x-superagent-signature": signWebhookPayload(WEBHOOK_SECRET, timestamp, rawBody),
    "x-superagent-timestamp": timestamp,
  };
}

function operatorHeaders(): Record<string, string> {
  return { "x-auth-token": authToken };
}

async function waitForHttpReady(timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await httpRequest("/api/status", { method: "GET" });
      if (response.status > 0) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server never answered /api/status: ${String(lastError)}`);
}

async function readServerInfo(timeoutMs = 5_000): Promise<{ port?: number; authToken?: string }> {
  const file = path.join(configDir, "server-info.json");
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (parsed?.authToken) return parsed;
    } catch {
      // The listener writes the file from its `listening` callback; poll briefly.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`server-info.json was not written under the isolated config dir: ${file}`);
}

function buildFixtureManifest(
  schema: string,
  id: string,
  name: string,
  http: unknown[],
  configDefaults: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    $schema: schema,
    id,
    name,
    version: "1.0.0",
    description: `${name} fixture for the real-HTTP plugin ingress test.`,
    engine: { superagent: ">=1.0.0", runtime: "bun", entry: "index.mjs" },
    permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
    config: { defaults: configDefaults },
    contributes: { http },
  };
}

function materializeFixture(id: string, manifestJson: Record<string, unknown>): PluginManifest {
  const dir = path.join(tempRoot, "plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifestJson, null, 2));
  fs.writeFileSync(path.join(dir, "index.mjs"), HANDLER_SOURCE);
  const read = readPluginManifest(dir, id);
  if (!read.manifest) throw new Error(`invalid fixture manifest for ${id}: ${JSON.stringify(read.issues)}`);
  return read.manifest;
}

const fixtureManifests: PluginManifest[] = [];

function registerRoute(manifest: PluginManifest, route: PluginManifest["http"][number]): void {
  const issues: ManifestIssue[] = [];
  const result = pluginHttpRegistry.register(
    {
      id: route.id,
      method: route.method,
      path: route.path,
      auth: route.auth,
      verify: route.verify,
      allowUnsignedLoopback: route.allowUnsignedLoopback,
      configKeys: route.configKeys,
      maxBodyBytes: route.maxBodyBytes,
      pluginId: manifest.id,
      dir: manifest.dir,
      manifest,
      run: route.run,
    },
    issues,
  );
  if (!result.ok) throw new Error(`failed to register ${route.id}: ${result.error}`);
}

/**
 * `GET /api/plugins` calls `pluginHost.getStatuses()`, which lazily reloads the
 * host; a reload disposes extensions via `resetPluginExtensions()` and clears
 * this registry before re-registering from disk. The fixtures are registered
 * manually (no host), so re-assert them whenever a test may have triggered a
 * reload.
 */
function ensureFixtureRoutesRegistered(): void {
  const present = new Set(
    pluginHttpRegistry.list().map((definition) => `${definition.method} ${definition.pluginId} ${definition.path}`),
  );
  for (const manifest of fixtureManifests) {
    for (const route of manifest.http) {
      if (present.has(`${route.method} ${manifest.id} ${route.path}`)) continue;
      registerRoute(manifest, route);
    }
  }
}

beforeAll(async () => {
  // Isolate every config write (server-info token, webhook secrets, audit log)
  // away from the operator's real ~/.superagent-r before the server boots.
  previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-server-e2e-"));
  configDir = path.join(tempRoot, "config");
  fs.mkdirSync(configDir, { recursive: true });
  process.env.SUPERAGENT_CONFIG_DIR = configDir;

  const manifestModule = await import("../../src/core/plugins/manifest.js");
  const httpRoutesModule = await import("../../src/core/plugins/httpRoutes.js");
  const inProcessModule = await import("../../src/core/plugins/inProcess.js");
  const webhookAuthModule = await import("../../src/core/plugins/webhookAuth.js");
  const serverModule = await import("../../src/server.js");
  const securityModule = await import("../../src/core/utils/serverSecurity.js");

  runServer = serverModule.runServer;
  ensureServerAuthToken = securityModule.ensureServerAuthToken;
  pluginHttpRegistry = httpRoutesModule.pluginHttpRegistry;
  resetPluginModules = inProcessModule.resetPluginModules;
  readPluginManifest = manifestModule.readPluginManifest;
  signWebhookPayload = webhookAuthModule.signWebhookPayload;
  setWebhookSecret = webhookAuthModule.setWebhookSecret;
  resetWebhookRateLimits = webhookAuthModule.resetWebhookRateLimits;

  const mainManifest = materializeFixture(
    PLUGIN_ID,
    buildFixtureManifest(manifestModule.PLUGIN_SCHEMA_V2, PLUGIN_ID, "E2E webhook hook", [
      {
        id: "signed",
        method: "POST",
        path: "signed",
        auth: "public",
        verify: "core",
        allowUnsignedLoopback: false,
        maxBodyBytes: SIGNED_MAX_BODY_BYTES,
        run: { import: "handleCore" },
      },
      {
        id: "vendor",
        method: "POST",
        path: "vendor",
        auth: "public",
        verify: "plugin",
        maxBodyBytes: 4096,
        run: { import: "handleVendor" },
      },
      {
        id: "loopback",
        method: "POST",
        path: "loopback",
        auth: "public",
        verify: "core",
        allowUnsignedLoopback: true,
        maxBodyBytes: 4096,
        run: { import: "handleCore" },
      },
      {
        id: "operator",
        method: "POST",
        path: "operator",
        auth: "operator",
        maxBodyBytes: 4096,
        run: { import: "handleOperator" },
      },
    ], { vendorSecret: VENDOR_SECRET }),
  );
  fixtureManifests.push(mainManifest);

  // A separate plugin id gets a separate rate-limit bucket, so the flood test
  // can never poison the signed/guard cases on the fixture above.
  const floodManifest = materializeFixture(
    FLOOD_PLUGIN_ID,
    buildFixtureManifest(manifestModule.PLUGIN_SCHEMA_V2, FLOOD_PLUGIN_ID, "E2E flood hook", [
      {
        id: "flood",
        method: "POST",
        path: "hook",
        auth: "public",
        verify: "core",
        allowUnsignedLoopback: false,
        maxBodyBytes: 4096,
        run: { import: "handleCore" },
      },
    ]),
  );
  fixtureManifests.push(floodManifest);
  ensureFixtureRoutesRegistered();

  authToken = ensureServerAuthToken();
  setWebhookSecret(PLUGIN_ID, WEBHOOK_SECRET);

  port = await getFreePort();
  server = await runServer(port, true /* silent */);
  if (!server) throw new Error("runServer returned null: the chosen port was already in use");
  await waitForHttpReady();
  serverInfo = await readServerInfo();
}, 120_000);

afterAll(async () => {
  resetWebhookRateLimits?.();
  try {
    setWebhookSecret?.(PLUGIN_ID, null);
  } catch {
    // The config dir may already be disposable at teardown.
  }
  const activeServer = server;
  if (activeServer) {
    try {
      (activeServer as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      // Optional on older node:http implementations.
    }
    await new Promise<void>((resolve) => {
      try {
        activeServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  try {
    pluginHttpRegistry?.reset();
  } catch {}
  try {
    resetPluginModules?.();
  } catch {}
  if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  } catch {
    // Windows may keep a freshly imported module mapped; the temp dir is disposable.
  }
});

beforeEach(() => {
  // A previous test may have reloaded the plugin host (see ensureFixtureRoutesRegistered).
  ensureFixtureRoutesRegistered();
});

describe("real Core listener fixture", () => {
  it("boots on an allocated loopback port and persists the token in the isolated config dir", () => {
    expect(port).toBeGreaterThan(0);
    expect(server).not.toBeNull();
    expect(serverInfo.port).toBe(port);
    expect(serverInfo.authToken).toBe(authToken);
    expect(configDir.startsWith(tempRoot)).toBe(true);
    expect(fs.existsSync(path.join(configDir, "server-info.json"))).toBe(true);
    expect(fs.existsSync(path.join(configDir, `server-info-${port}.json`))).toBe(true);
  });
});

describe("plugin webhook ingress over real HTTP", () => {
  it("accepts a signed core-verified webhook without the Core bearer token", async () => {
    const rawBody = JSON.stringify({ event: "ping", delivery: 7 });
    const response = await httpRequest(SIGNED_PATH, {
      body: rawBody,
      headers: signedHeaders(rawBody),
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      handledBy: "core",
      plugin: PLUGIN_ID,
      contribution: "signed",
      method: "POST",
      rawBody,
      parsed: { event: "ping", delivery: 7 },
    });
    expect(response.body.rawBytes).toBe(Buffer.byteLength(rawBody, "utf8"));
  });

  it("rejects an unsigned loopback webhook because allowUnsignedLoopback is false", async () => {
    const response = await httpRequest(SIGNED_PATH, { body: JSON.stringify({ event: "unsigned" }) });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      success: false,
      error: "Invalid webhook authentication",
      reason: "missing_signature",
    });
  });

  it("accepts an opted-in unsigned loopback webhook but not through a proxy or spoofed Host", async () => {
    const accepted = await httpRequest(LOOPBACK_PATH, { body: JSON.stringify({ event: "local-bot" }) });
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({
      handledBy: "core",
      plugin: PLUGIN_ID,
      contribution: "loopback",
      parsed: { event: "local-bot" },
    });

    const proxied = await httpRequest(LOOPBACK_PATH, {
      body: "{}",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(proxied.status).toBe(401);
    expect(proxied.body).toMatchObject({ success: false, reason: "loopback_required" });

    const rebinding = await httpRequest(LOOPBACK_PATH, { body: "{}", headers: { host: "attacker.example" } });
    expect(rebinding.status).toBe(401);
    expect(rebinding.body).toMatchObject({ success: false, error: "Invalid webhook authentication" });
  });

  it("verifies the HMAC of a body whose multi-byte character is split across TCP chunks", async () => {
    const rawBody = JSON.stringify({ msg: MULTI_BYTE_MESSAGE });
    const encoded = Buffer.from(rawBody, "utf8");
    // Split one byte into the first 3-byte character (日), so neither half of the
    // request body is valid UTF-8 on its own. Only decode-once readBody can pass.
    const prefixLength = Buffer.byteLength('{"msg":"', "utf8");
    const splitAfterByte = prefixLength + 1;
    // First byte of the 3-byte character, then a continuation byte: replacing
    // either half with U+FFFD would change the raw body and break the HMAC.
    expect(encoded[splitAfterByte - 1]).toBeGreaterThanOrEqual(0xe0);
    expect(encoded[splitAfterByte]).toBeGreaterThanOrEqual(0x80);
    expect(encoded[splitAfterByte]).toBeLessThan(0xc0);

    const response = await httpRequest(SIGNED_PATH, {
      body: rawBody,
      splitAfterByte,
      headers: signedHeaders(rawBody),
    });

    expect(response.status).toBe(201);
    expect(response.body.rawBody).toBe(rawBody);
    expect(response.body.parsed).toEqual({ msg: MULTI_BYTE_MESSAGE });
  });

  it("rejects a body over the route's maxBodyBytes with 413", async () => {
    const oversized = JSON.stringify({ payload: "x".repeat(SIGNED_MAX_BODY_BYTES * 2) });
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(SIGNED_MAX_BODY_BYTES);

    const response = await httpRequest(SIGNED_PATH, { body: oversized });

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      error: "PLUGIN_WEBHOOK_BODY_TOO_LARGE",
      limit: SIGNED_MAX_BODY_BYTES,
    });
    expect(response.body).not.toHaveProperty("handledBy");
  });

  it("rejects an oversized webhook while its declared body is still streaming", async () => {
    // 8 MiB is far below the global 32 MiB ceiling but far above the route's
    // 1 KiB cap. Only the route cap can explain a reply after 16 KiB, before
    // the remaining declared bytes were ever sent.
    const declaredBytes = 8 * 1024 * 1024;
    const prefix = Buffer.alloc(16 * 1024, 0x61);

    const response = await httpRequestPrefixOnly(SIGNED_PATH, {
      declaredBytes,
      prefix,
      timeoutMs: 10_000,
    });

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      error: "PLUGIN_WEBHOOK_BODY_TOO_LARGE",
      limit: SIGNED_MAX_BODY_BYTES,
    });
    expect(response.body).not.toHaveProperty("handledBy");
  }, 20_000);

  it("delivers a signed body just under the route's maxBodyBytes to the handler", async () => {
    const rawBody = JSON.stringify({ event: "under-cap", pad: "z".repeat(SIGNED_MAX_BODY_BYTES - 128) });
    const bytes = Buffer.byteLength(rawBody, "utf8");
    expect(bytes).toBeLessThanOrEqual(SIGNED_MAX_BODY_BYTES);
    expect(bytes).toBeGreaterThan(SIGNED_MAX_BODY_BYTES - 128);

    const response = await httpRequest(SIGNED_PATH, { body: rawBody, headers: signedHeaders(rawBody) });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      handledBy: "core",
      plugin: PLUGIN_ID,
      contribution: "signed",
      rawBody,
      parsed: { event: "under-cap" },
    });
    expect(response.body.rawBytes).toBe(bytes);
  });

  it("refuses a browser-style request with an Origin header even when it is signed", async () => {
    const rawBody = JSON.stringify({ event: "browser" });
    const response = await httpRequest(SIGNED_PATH, {
      body: rawBody,
      headers: { ...signedHeaders(rawBody), Origin: "http://127.0.0.1:54681" },
    });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      success: false,
      error: "PLUGIN_PUBLIC_ROUTE_BROWSER_ORIGIN",
    });
  });

  it("writes the webhook audit trail under the isolated config dir", async () => {
    const accepted = JSON.stringify({ event: "audited" });
    const delivered = await httpRequest(SIGNED_PATH, { body: accepted, headers: signedHeaders(accepted) });
    const rejected = await httpRequest(SIGNED_PATH, { body: accepted });
    expect(delivered.status).toBe(201);
    expect(rejected.status).toBe(401);

    const auditPath = path.join(configDir, "logs", "plugin-webhooks.log");
    expect(auditPath.startsWith(tempRoot)).toBe(true);
    const lines = fs.readFileSync(auditPath, "utf-8").split(/\r?\n/).filter(Boolean);
    const entries = lines.map((line) => JSON.parse(line)).filter((entry) => entry.plugin === PLUGIN_ID);

    expect(entries.some((entry) => entry.outcome === "delivered" && entry.status === 201)).toBe(true);
    expect(entries.some((entry) => entry.outcome === "rejected" && entry.reason === "missing_signature")).toBe(true);
  });
});

describe("Core bearer gate exemption scope", () => {
  it("keeps /api/plugins management behind the bearer gate", async () => {
    const unauthorized = await httpRequest("/api/plugins", { method: "GET" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toMatchObject({ error: "Unauthorized" });

    const authorized = await httpRequest("/api/plugins", { method: "GET", headers: operatorHeaders() });
    expect(authorized.status).toBe(200);
    expect(authorized.body).toMatchObject({ success: true });
  });

  it("exempts only POST under /api/plugin/ from the bearer gate", async () => {
    const unauthorized = await httpRequest(SIGNED_PATH, { method: "GET" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toMatchObject({ error: "Unauthorized" });

    // Past the gate there is no GET route, so the dispatch table answers 404.
    const authorized = await httpRequest(SIGNED_PATH, { method: "GET", headers: operatorHeaders() });
    expect(authorized.status).toBe(404);
    expect(authorized.body).toMatchObject({ success: false });
  });

  it("re-checks the operator credential inside dispatch for operator plugin routes", async () => {
    const unauthorized = await httpRequest(OPERATOR_PATH, { body: "{}" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toMatchObject({ success: false, error: "Unauthorized" });

    const authorized = await httpRequest(OPERATOR_PATH, { body: "{}", headers: operatorHeaders() });
    expect(authorized.status).toBe(200);
    expect(authorized.body).toMatchObject({ handledBy: "operator", plugin: PLUGIN_ID });
  });
});

describe('verify:"plugin" webhook delegation', () => {
  it("delegates signature checking to the plugin handler instead of the Core HMAC", async () => {
    const rawBody = JSON.stringify({ action: "push", ref: "refs/heads/main" });

    const unsigned = await httpRequest(VENDOR_PATH, { body: rawBody });
    expect(unsigned.status).toBe(401);
    expect(unsigned.body).toMatchObject({ handledBy: "plugin", error: "VENDOR_SIGNATURE_INVALID" });

    const signature = `sha256=${crypto.createHmac("sha256", VENDOR_SECRET).update(rawBody, "utf8").digest("hex")}`;
    const signed = await httpRequest(VENDOR_PATH, {
      body: rawBody,
      headers: { "x-vendor-signature": signature },
    });
    expect(signed.status).toBe(202);
    expect(signed.body).toMatchObject({
      handledBy: "plugin",
      plugin: PLUGIN_ID,
      contribution: "vendor",
      rawBody,
      parsed: { action: "push", ref: "refs/heads/main" },
    });
  });
});

describe("webhook rate limit over real sockets", () => {
  it(`rate-limits an unauthenticated flood after ${RATE_LIMIT_PER_WINDOW} requests per window`, async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < RATE_LIMIT_PER_WINDOW; attempt += 1) {
      const response = await httpRequest(FLOOD_PATH, { body: "{}" });
      statuses.push(response.status);
    }
    expect(statuses.every((status) => status === 401)).toBe(true);

    const limited = await httpRequest(FLOOD_PATH, { body: "{}" });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ success: false, error: "PLUGIN_WEBHOOK_RATE_LIMITED" });
  }, 60_000);
});
