import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_WEBHOOK_SKEW_MS,
  generateWebhookSecret,
  getWebhookSecret,
  resetWebhookRateLimits,
  setWebhookSecret,
  signWebhookPayload,
  verifyWebhookRequest,
} from "../../src/core/plugins/webhookAuth.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";
import { _resetSecretStoreForTests } from "../../src/core/config/secretStore.js";

let previousConfigDir: string | undefined;
let configDir: string;
const PLUGIN = "signed-plugin";

function sign(secret: string, rawBody: string, timestamp = Date.now()): Record<string, string> {
  const value = String(timestamp);
  return {
    "x-superagent-timestamp": value,
    "x-superagent-signature": signWebhookPayload(secret, value, rawBody),
  };
}

function configFile(): string {
  return path.join(configDir, "model-config.json");
}

function readRawConfig(): string {
  return fs.readFileSync(configFile(), "utf-8");
}

function storedSecret(pluginId = PLUGIN): string {
  return JSON.parse(readRawConfig()).plugins.webhookSecrets[pluginId];
}

/** Seed model-config.json directly, the way an older Superagent build wrote it. */
function writeRawConfig(value: unknown): void {
  fs.writeFileSync(configFile(), JSON.stringify(value, null, 2), "utf-8");
  clearModelConfigCache();
}

describe("plugin webhook authentication", () => {
  beforeEach(() => {
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-webhook-"));
    // Isolate the config dir AND the master key: the secret store caches the
    // key per process, so a stale key from a previous test dir would otherwise
    // be reused and the real ~/.superagent-r key would never be touched anyway.
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    resetWebhookRateLimits();
  });

  afterEach(() => {
    setWebhookSecret(PLUGIN, null);
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it("encrypts the per-plugin secret at rest and reads it back in plaintext", () => {
    expect(getWebhookSecret(PLUGIN)).toBeNull();
    setWebhookSecret(PLUGIN, "abc123");
    expect(getWebhookSecret(PLUGIN)).toBe("abc123");

    const raw = readRawConfig();
    expect(fs.existsSync(configFile())).toBe(true);
    // The stored value is an AES-256-GCM envelope and the plaintext is nowhere
    // in the file (or in the atomic-write backup copy of it).
    expect(storedSecret()).toMatch(/^enc:v1:/);
    expect(raw).toContain("enc:v1:");
    expect(raw).not.toContain("abc123");
    const backupFile = `${configFile()}.bak`;
    if (fs.existsSync(backupFile)) expect(fs.readFileSync(backupFile, "utf-8")).not.toContain("abc123");

    // A later read-modify-write must not nest a second envelope around the first.
    const firstEnvelope = storedSecret();
    setWebhookSecret("another-plugin", "other-secret");
    expect(storedSecret()).toBe(firstEnvelope);
    expect(storedSecret("another-plugin")).toMatch(/^enc:v1:/);
    expect(getWebhookSecret(PLUGIN)).toBe("abc123");

    setWebhookSecret(PLUGIN, null);
    expect(getWebhookSecret(PLUGIN)).toBeNull();
  });

  it("reads a legacy plaintext secret and eagerly re-encrypts it", () => {
    const LEGACY = "legacy-plain-secret";
    writeRawConfig({ providers: [], plugins: { webhookSecrets: { [PLUGIN]: LEGACY } } });

    // Backwards compat: a value written before encryption existed still works.
    expect(getWebhookSecret(PLUGIN)).toBe(LEGACY);

    // That read migrated the value: the file (and its atomic-write backup) now
    // hold an envelope and the plaintext signing key is gone.
    expect(storedSecret()).toMatch(/^enc:v1:/);
    expect(readRawConfig()).not.toContain(LEGACY);
    const backupFile = `${configFile()}.bak`;
    if (fs.existsSync(backupFile)) expect(fs.readFileSync(backupFile, "utf-8")).not.toContain(LEGACY);

    // A second read reuses the envelope instead of nesting another one.
    const envelope = storedSecret();
    expect(getWebhookSecret(PLUGIN)).toBe(LEGACY);
    expect(storedSecret()).toBe(envelope);

    setWebhookSecret(PLUGIN, LEGACY);
    expect(storedSecret()).toMatch(/^enc:v1:/);
    expect(getWebhookSecret(PLUGIN)).toBe(LEGACY);
  });

  it("fails closed without throwing when a stored secret cannot be decrypted", () => {
    // Well-formed envelope, wrong authentication tag: decryptSecret() returns "".
    const corrupt = `enc:v1:${Buffer.alloc(29, 7).toString("base64")}`;
    writeRawConfig({ providers: [], plugins: { webhookSecrets: { [PLUGIN]: corrupt } } });

    expect(() => getWebhookSecret(PLUGIN)).not.toThrow();
    expect(getWebhookSecret(PLUGIN)).toBeNull();
    // The ciphertext is never handed back as if it were a usable secret.
    expect(getWebhookSecret(PLUGIN)).not.toBe(corrupt);

    const body = "{}";
    expect(
      verifyWebhookRequest({
        pluginId: PLUGIN,
        rawBody: body,
        headers: sign("whatever", body),
        remoteAddress: "203.0.113.11",
      }),
    ).toEqual({ ok: false, reason: "no_secret" });
  });

  it("fails closed when the master key no longer matches the stored secret", () => {
    setWebhookSecret(PLUGIN, "before-rotation");
    const envelope = storedSecret();
    expect(envelope).toMatch(/^enc:v1:/);

    // Simulate the file being copied to a machine whose ~/.superagent-r key is
    // gone: the next read mints a fresh key, so the old envelope is unreadable.
    for (const file of [".secret-key", ".secret-key.bak"]) {
      fs.rmSync(path.join(configDir, file), { force: true });
    }
    _resetSecretStoreForTests();

    expect(() => getWebhookSecret(PLUGIN)).not.toThrow();
    expect(getWebhookSecret(PLUGIN)).toBeNull();
    // The on-disk document is preserved, not clobbered by the failed read.
    expect(storedSecret()).toBe(envelope);
  });

  it("generates a high-entropy secret", () => {
    const secret = generateWebhookSecret();
    expect(secret.length).toBeGreaterThanOrEqual(40);
    expect(generateWebhookSecret()).not.toBe(secret);
  });

  it("accepts a correctly signed request and rejects tampering", () => {
    setWebhookSecret(PLUGIN, "s3cret");
    const body = JSON.stringify({ event: "push" });

    expect(verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers: sign("s3cret", body) })).toEqual({ ok: true });

    expect(
      verifyWebhookRequest({ pluginId: PLUGIN, rawBody: `${body} `, headers: sign("s3cret", body) }),
    ).toEqual({ ok: false, reason: "bad_signature" });

    expect(
      verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers: sign("wrong-secret", body) }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects stale or missing timestamps and missing credentials", () => {
    setWebhookSecret(PLUGIN, "s3cret");
    const body = "{}";
    const stale = Date.now() - MAX_WEBHOOK_SKEW_MS - 1000;

    expect(verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers: sign("s3cret", body, stale) })).toEqual({
      ok: false,
      reason: "bad_timestamp",
    });

    expect(verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers: {} })).toEqual({
      ok: false,
      reason: "missing_signature",
    });

    expect(
      verifyWebhookRequest({
        pluginId: PLUGIN,
        rawBody: body,
        headers: { "x-superagent-signature": "sha256=deadbeef", "x-superagent-timestamp": "nope" },
      }),
    ).toEqual({ ok: false, reason: "bad_timestamp" });
  });

  it("fails closed when no secret is configured", () => {
    expect(verifyWebhookRequest({ pluginId: "unconfigured", rawBody: "{}", headers: sign("x", "{}") })).toEqual({
      ok: false,
      reason: "no_secret",
    });
  });

  it("supports a plain shared-secret header with a timing-safe compare", () => {
    setWebhookSecret(PLUGIN, "plain-secret");
    expect(
      verifyWebhookRequest({
        pluginId: PLUGIN,
        rawBody: "{}",
        headers: { "x-superagent-secret": "plain-secret" },
        remoteAddress: "127.0.0.1",
      }),
    ).toEqual({ ok: true });
    expect(
      verifyWebhookRequest({
        pluginId: PLUGIN,
        rawBody: "{}",
        headers: { "x-superagent-secret": "nope" },
        remoteAddress: "127.0.0.1",
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
    // A static bearer secret is replayable, so it is loopback-only.
    expect(
      verifyWebhookRequest({
        pluginId: PLUGIN,
        rawBody: "{}",
        headers: { "x-superagent-secret": "plain-secret" },
        remoteAddress: "203.0.113.9",
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rate-limits one caller per plugin", () => {
    setWebhookSecret(PLUGIN, "s3cret");
    const body = "{}";
    const headers = sign("s3cret", body);
    const now = Date.now();
    let last = verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers, remoteAddress: "203.0.113.7", now });
    for (let index = 0; index < 70; index += 1) {
      last = verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers, remoteAddress: "203.0.113.7", now });
    }
    expect(last).toEqual({ ok: false, reason: "rate_limited" });
    // A different peer keeps its own bucket.
    expect(
      verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers, remoteAddress: "198.51.100.9", now }),
    ).toEqual({ ok: true });
  });

  it("sweeps expired buckets so rotating peers cannot grow the map forever", () => {
    setWebhookSecret(PLUGIN, "s3cret");
    const body = "{}";
    const headers = sign("s3cret", body);
    const start = Date.now();

    // Fill well past the sweep threshold with peers that all expire together.
    for (let index = 0; index < 600; index += 1) {
      verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers, remoteAddress: `10.0.0.${index}`, now: start });
    }

    // A later window must not inherit the stale buckets: the sweep runs and the
    // new peer is admitted rather than being rejected by a full map.
    const later = start + 61_000;
    expect(
      verifyWebhookRequest({ pluginId: PLUGIN, rawBody: body, headers, remoteAddress: "192.0.2.44", now: later }),
    ).toEqual({ ok: true });
  });
});
