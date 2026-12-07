/**
 * Self-verified plugin webhooks (`verify: "plugin"`).
 *
 * A public HTTP route with `verify: "plugin"` delegates signature checking to
 * the plugin's own handler, while Core keeps ownership of the transport guards:
 * POST-only, browser `Origin`/`Referer` refusal, the per-route body cap, the
 * per-plugin/per-peer rate limit and the audit trail.
 *
 * The fixture plugin implements a GitHub-style vendor scheme: a constant-time
 * HMAC-SHA256 over the exact raw request body (no timestamp). Core's own
 * `x-superagent-signature` scheme is deliberately not used, so a request that
 * is accepted proves the plugin — not Core — verified it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleServerRoute } from "../../src/serverRoutes.js";
import { pluginHttpRegistry } from "../../src/core/plugins/httpRoutes.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest, type PluginManifest } from "../../src/core/plugins/manifest.js";
import { validateTrustPolicy } from "../../src/core/plugins/trust.js";
import { resetPluginModules } from "../../src/core/plugins/inProcess.js";
import { resetWebhookRateLimits } from "../../src/core/plugins/webhookAuth.js";
import { readWebhookAudit, webhookAuditPath } from "../../src/core/plugins/webhookAudit.js";

const PLUGIN_ID = "vendor-hook";
const ROUTE_ID = "push";
const VENDOR_SECRET = "vendor-secret-abc123";
const MAX_BODY_BYTES = 2048;
const HOOK_PATH = `/api/plugin/${PLUGIN_ID}/${ROUTE_ID}`;
const ORIGINAL_CWD = process.cwd();
let previousConfigDir: string | undefined;

const HANDLER_SOURCE = [
  'import { createHmac, timingSafeEqual } from "node:crypto";',
  "",
  'const SIGNATURE_HEADER = "x-vendor-signature";',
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
  "function verifyVendorSignature(secret, rawBody, signature) {",
  "  if (!secret || !signature) return false;",
  '  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");',
  '  const provided = Buffer.from(signature, "utf8");',
  '  const wanted = Buffer.from(expected, "utf8");',
  "  if (provided.length !== wanted.length) return false;",
  "  return timingSafeEqual(provided, wanted);",
  "}",
  "",
  "export async function handleVendorWebhook(envelope) {",
  "  const args = envelope.args || {};",
  '  const rawBody = typeof args.rawBody === "string" ? args.rawBody : "";',
  "  const config = envelope.config || {};",
  '  const secret = typeof config.webhookSecret === "string" ? config.webhookSecret : "";',
  "  const signature = headerValue(args.headers, SIGNATURE_HEADER);",
  "  const seen = {",
  '    handledBy: "plugin",',
  "    plugin: envelope.plugin,",
  '    contribution: envelope.contribution ? envelope.contribution.id : "",',
  "    method: args.method,",
  "    path: args.path,",
  "    query: args.query,",
  "    rawBody: rawBody,",
  '    rawBytes: Buffer.byteLength(rawBody, "utf8"),',
  "    parsed: args.body,",
  "    configKeys: Object.keys(config),",
  "  };",
  "  if (!verifyVendorSignature(secret, rawBody, signature)) {",
  '    return { status: 401, body: { ...seen, error: "VENDOR_SIGNATURE_INVALID" } };',
  "  }",
  "  return { status: 201, body: seen };",
  "}",
  "",
].join("\n");

const PLUGIN_MANIFEST = {
  $schema: PLUGIN_SCHEMA_V2,
  id: PLUGIN_ID,
  name: "Vendor hook",
  version: "1.0.0",
  description: "Self-verified webhook fixture (plugin owns signature verification).",
  kind: ["http"],
  engine: { superagent: ">=1.0.0", runtime: "bun", entry: "index.mjs" },
  permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
  config: { defaults: { webhookSecret: VENDOR_SECRET } },
  contributes: {
    http: [
      {
        id: ROUTE_ID,
        method: "POST",
        path: ROUTE_ID,
        auth: "public",
        verify: "plugin",
        maxBodyBytes: MAX_BODY_BYTES,
        run: { import: "handleVendorWebhook" },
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

/** Vendor scheme: HMAC-SHA256 over the exact raw body, `sha256=<hex>`. */
function vendorSignature(rawBody: string, secret = VENDOR_SECRET): string {
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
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
    socket: { remoteAddress: options.remoteAddress ?? "127.0.0.1" },
    body: options.body,
  } as any;
  const url = new URL(`http://127.0.0.1:7788${pathname}${options.search || ""}`);
  const handled = await handleServerRoute(req, {} as any, pathname, url, ctx);
  return { handled, captured };
}

function readAuditLines(file: string): any[] {
  return fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("plugin-verified webhooks (verify: \"plugin\")", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-webhook-"));
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    // Webhook audit lives under the config root; isolate it per test.
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempDir, "config");
    pluginDir = path.join(tempDir, "plugins", PLUGIN_ID);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(PLUGIN_MANIFEST, null, 2));
    fs.writeFileSync(path.join(pluginDir, "index.mjs"), HANDLER_SOURCE);

    const read = readPluginManifest(pluginDir, PLUGIN_ID);
    if (!read.manifest) throw new Error(`invalid fixture manifest: ${JSON.stringify(read.issues)}`);
    expect(read.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    manifest = read.manifest;
    expect(manifest.http).toHaveLength(1);
    expect(manifest.http[0]).toMatchObject({
      id: ROUTE_ID,
      method: "POST",
      auth: "public",
      verify: "plugin",
      maxBodyBytes: MAX_BODY_BYTES,
    });

    const issues = [...read.issues];
    for (const route of manifest.http) {
      const registered = pluginHttpRegistry.register(
        {
          id: route.id,
          method: route.method,
          path: route.path,
          auth: route.auth,
          verify: route.verify,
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

    resetWebhookRateLimits();
  });

  afterEach(() => {
    process.chdir(ORIGINAL_CWD);
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    pluginHttpRegistry.reset();
    resetPluginModules();
    resetWebhookRateLimits();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Windows may keep an imported module mapped briefly; the temp dir is disposable.
    }
  });

  it("accepts a vendor-signed payload from a non-loopback peer with a byte-exact raw body", async () => {
    // CRLF between tokens, multi-byte unicode inside a string and a trailing
    // space: any trim, line-ending normalization or JSON round-trip would break
    // the signature or the echoed identity.
    const rawBody = '{\r\n  "event": "push",\r\n  "note": "héllo 世界 🚀",\r\n  "trailing": true\r\n} ';
    expect(Buffer.byteLength(rawBody, "utf8")).not.toBe(rawBody.length);

    const { handled, captured } = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: "203.0.113.7",
      headers: { "x-vendor-signature": vendorSignature(rawBody), "content-type": "application/json" },
    });

    expect(handled).toBe(true);
    expect(captured.status).toBe(201);
    expect(captured.body).toMatchObject({
      handledBy: "plugin",
      plugin: PLUGIN_ID,
      contribution: ROUTE_ID,
      method: "POST",
      path: "/",
      query: {},
    });
    // Byte-exact identity: the handler saw the same string Core received.
    expect(captured.body.rawBody).toBe(rawBody);
    expect(
      Buffer.from(captured.body.rawBody, "utf8").equals(Buffer.from(rawBody, "utf8")),
    ).toBe(true);
    expect(captured.body.rawBytes).toBe(Buffer.byteLength(rawBody, "utf8"));
    expect(captured.body.parsed).toEqual({ event: "push", note: "héllo 世界 🚀", trailing: true });
    // The handler reads its secret from the envelope's plugin config.
    expect(captured.body.configKeys).toContain("webhookSecret");
  });

  it("lets the plugin reject a bad signature with its own 401 (Core does not pre-reject)", async () => {
    const rawBody = JSON.stringify({ event: "push" });

    const wrongSecret = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: "203.0.113.8",
      headers: { "x-vendor-signature": vendorSignature(rawBody, "not-the-vendor-secret") },
    });
    expect(wrongSecret.captured.status).toBe(401);
    expect(wrongSecret.captured.body).toMatchObject({
      handledBy: "plugin",
      error: "VENDOR_SIGNATURE_INVALID",
    });

    const tampered = await call("POST", HOOK_PATH, {
      body: `${rawBody} `,
      remoteAddress: "203.0.113.8",
      headers: { "x-vendor-signature": vendorSignature(rawBody) },
    });
    expect(tampered.captured.status).toBe(401);
    expect(tampered.captured.body.error).toBe("VENDOR_SIGNATURE_INVALID");

    const missing = await call("POST", HOOK_PATH, { body: rawBody, remoteAddress: "203.0.113.8", headers: {} });
    expect(missing.captured.status).toBe(401);
    expect(missing.captured.body.handledBy).toBe("plugin");

    // Core's own HMAC headers are not consulted on a plugin-verified route.
    const coreScheme = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: "203.0.113.8",
      headers: {
        "x-superagent-signature": "sha256=deadbeef",
        "x-superagent-timestamp": String(Date.now()),
      },
    });
    expect(coreScheme.captured.status).toBe(401);
    expect(coreScheme.captured.body.handledBy).toBe("plugin");
  });

  it("refuses browser Origin/Referer requests before the handler runs", async () => {
    const rawBody = JSON.stringify({ event: "push" });
    const signature = vendorSignature(rawBody);

    const origin = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: "203.0.113.9",
      headers: { "x-vendor-signature": signature, origin: "https://evil.example" },
    });
    expect(origin.captured.status).toBe(403);
    expect(origin.captured.body).toEqual({
      success: false,
      error: "PLUGIN_PUBLIC_ROUTE_BROWSER_ORIGIN",
    });
    // A valid vendor signature was present, so Core refused before dispatch.
    expect(origin.captured.body).not.toHaveProperty("handledBy");

    const referer = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: "203.0.113.9",
      headers: { "x-vendor-signature": signature, referer: "https://evil.example/page" },
    });
    expect(referer.captured.status).toBe(403);
    expect(referer.captured.body.error).toBe("PLUGIN_PUBLIC_ROUTE_BROWSER_ORIGIN");
    expect(referer.captured.body).not.toHaveProperty("handledBy");
  });

  it("rejects a body over the route's maxBodyBytes with 413 PLUGIN_WEBHOOK_BODY_TOO_LARGE", async () => {
    const oversized = JSON.stringify({ padding: "a".repeat(MAX_BODY_BYTES) });
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_BODY_BYTES);

    const tooLarge = await call("POST", HOOK_PATH, {
      body: oversized,
      remoteAddress: "203.0.113.10",
      headers: { "x-vendor-signature": vendorSignature(oversized) },
    });
    expect(tooLarge.captured.status).toBe(413);
    expect(tooLarge.captured.body).toEqual({
      success: false,
      error: "PLUGIN_WEBHOOK_BODY_TOO_LARGE",
      limit: MAX_BODY_BYTES,
    });
    expect(tooLarge.captured.body).not.toHaveProperty("handledBy");

    // The cap is counted in bytes, not characters: this payload is shorter than
    // maxBodyBytes in UTF-16 code units but larger on the wire.
    const multibyte = JSON.stringify({ note: "世".repeat(700) });
    expect(multibyte.length).toBeLessThan(MAX_BODY_BYTES);
    expect(Buffer.byteLength(multibyte, "utf8")).toBeGreaterThan(MAX_BODY_BYTES);

    const multibyteRejected = await call("POST", HOOK_PATH, {
      body: multibyte,
      remoteAddress: "203.0.113.10",
      headers: { "x-vendor-signature": vendorSignature(multibyte) },
    });
    expect(multibyteRejected.captured.status).toBe(413);
    expect(multibyteRejected.captured.body.error).toBe("PLUGIN_WEBHOOK_BODY_TOO_LARGE");
  });

  it("rate-limits one peer after 60 requests/minute with 429 PLUGIN_WEBHOOK_RATE_LIMITED", async () => {
    const peer = "203.0.113.50";
    const rawBody = JSON.stringify({ event: "flood" });
    const headers = { "x-vendor-signature": vendorSignature(rawBody) };

    const accepted: (number | undefined)[] = [];
    for (let index = 0; index < 60; index += 1) {
      const response = await call("POST", HOOK_PATH, { body: rawBody, headers, remoteAddress: peer });
      accepted.push(response.captured.status);
    }
    expect(accepted).toEqual(Array.from({ length: 60 }, () => 201));

    const limited = await call("POST", HOOK_PATH, { body: rawBody, headers, remoteAddress: peer });
    expect(limited.captured.status).toBe(429);
    expect(limited.captured.body).toEqual({
      success: false,
      error: "PLUGIN_WEBHOOK_RATE_LIMITED",
    });

    // The bucket is per plugin + peer: a different caller keeps its own budget.
    const otherPeer = await call("POST", HOOK_PATH, { body: rawBody, headers, remoteAddress: "198.51.100.9" });
    expect(otherPeer.captured.status).toBe(201);
  });

  it("requires a public route for verify:plugin and refuses agent-trust http surfaces", () => {
    const operatorDir = path.join(tempDir, "plugins", "operator-verify");
    fs.mkdirSync(operatorDir, { recursive: true });
    fs.writeFileSync(
      path.join(operatorDir, "plugin.json"),
      JSON.stringify(
        {
          ...PLUGIN_MANIFEST,
          id: "operator-verify",
          contributes: {
            http: [
              {
                id: "bad",
                method: "POST",
                path: "bad",
                auth: "operator",
                verify: "plugin",
                maxBodyBytes: MAX_BODY_BYTES,
                run: { import: "handleVendorWebhook" },
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const read = readPluginManifest(operatorDir, "operator-verify");
    const issue = read.issues.find((entry) => entry.code === "http_verify_requires_public");
    expect(issue).toBeDefined();
    expect(issue!.severity).toBe("error");
    expect(issue!.message).toContain('verify:"plugin"');

    // The registry refuses the same combination even when the manifest is bypassed.
    const rejected = pluginHttpRegistry.register(
      {
        id: "bad",
        method: "POST",
        path: "bad",
        auth: "operator",
        verify: "plugin",
        maxBodyBytes: MAX_BODY_BYTES,
        pluginId: read.manifest!.id,
        dir: read.manifest!.dir,
        manifest: read.manifest!,
        run: { import: "handleVendorWebhook" },
      },
      [],
    );
    expect(rejected).toEqual({ ok: false, error: 'route "bad" uses verify:"plugin" but is not public' });

    // Agent-authored code may not contribute HTTP surfaces at all.
    const agentFindings = validateTrustPolicy(manifest, "agent");
    expect(agentFindings.errors).toContain("agent-authored plugins may not contribute http surfaces");
    expect(agentFindings.errors).toContain("agent-authored plugins may not use in-process handlers");

    // A user-trusted plugin may keep the public webhook.
    expect(validateTrustPolicy(manifest, "user").errors).toEqual([]);
    expect(pluginHttpRegistry.match("POST", HOOK_PATH)?.definition.auth).toBe("public");
    expect(pluginHttpRegistry.match("POST", HOOK_PATH)?.definition.verify).toBe("plugin");
  });

  it("audits delivered and rejected plugin-verified requests to plugins/webhooks.log", async () => {
    const peer = "203.0.113.60";
    const rawBody = JSON.stringify({ event: "audited" });

    const delivered = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: peer,
      headers: { "x-vendor-signature": vendorSignature(rawBody) },
    });
    expect(delivered.captured.status).toBe(201);

    const rejected = await call("POST", HOOK_PATH, {
      body: rawBody,
      remoteAddress: peer,
      headers: { "x-vendor-signature": vendorSignature(rawBody, "wrong-secret") },
    });
    expect(rejected.captured.status).toBe(401);

    const logFile = webhookAuditPath();
    // The audit trail lives under the configured config root, never in the workspace.
    expect(path.resolve(logFile).toLowerCase()).toContain(path.join("logs", "plugin-webhooks.log").toLowerCase());
    expect(fs.existsSync(path.join(tempDir, "plugins", "webhooks.log"))).toBe(false);
    expect(fs.existsSync(logFile)).toBe(true);

    const entries = readAuditLines(logFile);
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const acceptedLine = entries.find((entry) => entry.outcome === "delivered" && entry.status === 201);
    expect(acceptedLine).toMatchObject({
      plugin: PLUGIN_ID,
      route: ROUTE_ID,
      mode: "plugin",
      method: "POST",
      remote: peer,
      status: 201,
      outcome: "delivered",
    });
    expect(acceptedLine.bytes).toBe(Buffer.byteLength(rawBody, "utf8"));
    expect(acceptedLine.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const refusedLine = entries.find((entry) => entry.outcome === "rejected" && entry.status === 401);
    expect(refusedLine).toMatchObject({
      plugin: PLUGIN_ID,
      route: ROUTE_ID,
      mode: "plugin",
      method: "POST",
      remote: peer,
      status: 401,
      outcome: "rejected",
    });

    const audit = readWebhookAudit(PLUGIN_ID);
    expect(audit.matched).toBe(true);
    expect(audit.lines.length).toBe(entries.length);
  });
});
