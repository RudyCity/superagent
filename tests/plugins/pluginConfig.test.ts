import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearPluginConfig,
  deletePluginConfigValue,
  getPluginConfig,
  redactPluginConfig,
  resolvePluginConfig,
  setPluginConfigValue,
} from "../../src/core/plugins/pluginConfig.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";
import { getModelConfigPath, getRootConfigDir } from "../../src/core/config/paths.js";
import { _resetSecretStoreForTests } from "../../src/core/config/secretStore.js";
import type { PluginManifest } from "../../src/core/plugins/manifest.js";

let previousConfigDir: string | undefined;
let configDir: string;

/** Compare paths case-insensitively on Windows (mkdtemp drive-letter casing). */
function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Minimal manifest: only `id` and `config.defaults` are read by the module. */
function manifestWithDefaults(id: string, defaults: Record<string, unknown>): PluginManifest {
  return { id, config: { schema: null, defaults } } as unknown as PluginManifest;
}

function configFile(): string {
  return path.join(configDir, "model-config.json");
}

function readRawConfig(): string {
  return fs.readFileSync(configFile(), "utf-8");
}

function readStoredConfig(): any {
  return JSON.parse(readRawConfig());
}

/** Seed model-config.json directly, the way an older Superagent build wrote it. */
function writeRawConfig(value: unknown): void {
  fs.writeFileSync(configFile(), JSON.stringify(value, null, 2), "utf-8");
  clearModelConfigCache();
}

describe("plugin operator config (model-config.json plugins.config)", () => {
  beforeEach(() => {
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-config-"));
    // Isolate BEFORE any config read: the module resolves its dir lazily per call.
    // The secret store caches the master key per process, so reset it too — no
    // test may ever fall back to the real ~/.superagent-r key.
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
  });

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it("resolves to manifest defaults when the operator stored nothing", () => {
    expect(getPluginConfig("demo-plugin")).toEqual({});
    expect(resolvePluginConfig(manifestWithDefaults("demo-plugin", { region: "eu", retries: 2 }))).toEqual({
      region: "eu",
      retries: 2,
    });
  });

  it("stores overrides under plugins.config.<pluginId> and the override wins", () => {
    setPluginConfigValue("demo-plugin", "region", "us");
    setPluginConfigValue("demo-plugin", "retries", 5);

    expect(getPluginConfig("demo-plugin")).toEqual({ region: "us", retries: 5 });
    // Manifest default for `region` is overridden; untouched defaults survive.
    expect(resolvePluginConfig(manifestWithDefaults("demo-plugin", { region: "eu", retries: 2, mode: "safe" }))).toEqual({
      region: "us",
      retries: 5,
      mode: "safe",
    });

    const onDisk = readStoredConfig().plugins.config["demo-plugin"];
    expect(onDisk.retries).toBe(5);
    expect(onDisk.region).toMatch(/^enc:v1:/);
    expect(getPluginConfig("demo-plugin").region).toBe("us");
  });

  it("encrypts string overrides at rest, stores other types verbatim, and never double-encrypts", () => {
    const API_KEY = "sk-live-9f8e7d6c5b4a3f2e";
    const REGION = "eu-central-1";

    setPluginConfigValue("demo-plugin", "apiKey", API_KEY);
    setPluginConfigValue("demo-plugin", "region", REGION);
    setPluginConfigValue("demo-plugin", "retries", 7);
    setPluginConfigValue("demo-plugin", "enabled", false);
    setPluginConfigValue("demo-plugin", "limits", { rps: 5 });

    const raw = readRawConfig();
    expect(raw).toContain("enc:v1:");
    // Neither secret string survives anywhere in the file (or its .bak copy).
    expect(raw).not.toContain(API_KEY);
    expect(raw).not.toContain(REGION);
    const backupFile = `${configFile()}.bak`;
    if (fs.existsSync(backupFile)) {
      expect(fs.readFileSync(backupFile, "utf-8")).not.toContain(API_KEY);
    }

    const stored = readStoredConfig().plugins.config["demo-plugin"];
    expect(stored.apiKey).toMatch(/^enc:v1:/);
    expect(stored.region).toMatch(/^enc:v1:/);
    expect(stored.retries).toBe(7);
    expect(stored.enabled).toBe(false);
    expect(stored.limits).toEqual({ rps: 5 });

    expect(getPluginConfig("demo-plugin")).toEqual({
      apiKey: API_KEY,
      region: REGION,
      retries: 7,
      enabled: false,
      limits: { rps: 5 },
    });
    const resolved = resolvePluginConfig(
      manifestWithDefaults("demo-plugin", { apiKey: "manifest-default", mode: "safe" }),
    );
    expect(resolved.apiKey).toBe(API_KEY);
    expect(resolved.mode).toBe("safe");
    // Redaction keeps working on the plaintext view.
    expect(redactPluginConfig(resolved).apiKey).toBe("(set)");

    // A later write to another key re-uses the existing envelopes untouched.
    setPluginConfigValue("demo-plugin", "mode", "strict");
    const after = readStoredConfig().plugins.config["demo-plugin"];
    expect(after.apiKey).toBe(stored.apiKey);
    expect(after.region).toBe(stored.region);
    expect(getPluginConfig("demo-plugin").apiKey).toBe(API_KEY);
  });

  it("eagerly re-encrypts legacy plaintext overrides on read", () => {
    const LEGACY_KEY = "legacy-plain-key";
    writeRawConfig({
      providers: [],
      plugins: { config: { "demo-plugin": { region: "eu", retries: 2, apiKey: LEGACY_KEY } } },
    });

    // The plaintext copy is still returned to callers on the very first read...
    expect(getPluginConfig("demo-plugin")).toEqual({ region: "eu", retries: 2, apiKey: LEGACY_KEY });
    expect(resolvePluginConfig(manifestWithDefaults("demo-plugin", { region: "us" })).region).toBe("eu");

    // ...and that read migrated the strings in place: both keys now hold
    // envelopes, the number stays verbatim, and no plaintext remains on disk.
    const stored = readStoredConfig().plugins.config["demo-plugin"];
    expect(stored.region).toMatch(/^enc:v1:/);
    expect(stored.apiKey).toMatch(/^enc:v1:/);
    expect(stored.retries).toBe(2);
    expect(readRawConfig()).not.toContain(LEGACY_KEY);
    const backupFile = `${configFile()}.bak`;
    if (fs.existsSync(backupFile)) expect(fs.readFileSync(backupFile, "utf-8")).not.toContain(LEGACY_KEY);

    // A second read is a no-op: the envelopes are reused, never nested.
    expect(getPluginConfig("demo-plugin")).toEqual({ region: "eu", retries: 2, apiKey: LEGACY_KEY });
    expect(readStoredConfig().plugins.config["demo-plugin"]).toEqual(stored);

    setPluginConfigValue("demo-plugin", "region", "ap");
    const after = readStoredConfig().plugins.config["demo-plugin"];
    expect(after.region).toMatch(/^enc:v1:/);
    expect(after.apiKey).toBe(stored.apiKey);
    expect(getPluginConfig("demo-plugin")).toEqual({ region: "ap", retries: 2, apiKey: LEGACY_KEY });
  });

  it("fails closed without throwing when a stored override cannot be decrypted", () => {
    // Well-formed envelope, wrong authentication tag: decryptSecret() returns "".
    const corrupt = `enc:v1:${Buffer.alloc(29, 7).toString("base64")}`;
    writeRawConfig({ providers: [], plugins: { config: { "demo-plugin": { region: "eu", apiKey: corrupt } } } });

    expect(() => getPluginConfig("demo-plugin")).not.toThrow();
    const values = getPluginConfig("demo-plugin");
    expect(values.region).toBe("eu");
    // The undecryptable value is masked, never surfaced as ciphertext.
    expect(values.apiKey).toBe("");
    expect(JSON.stringify(values)).not.toContain("enc:v1:");
    // The masked override still shadows the manifest default rather than
    // silently falling back to a compiled-in secret.
    expect(resolvePluginConfig(manifestWithDefaults("demo-plugin", { apiKey: "manifest-default" })).apiKey).toBe("");
    expect(redactPluginConfig(values).apiKey).toBe("(set)");
  });

  it("fails closed when the master key no longer matches the stored override", () => {
    setPluginConfigValue("demo-plugin", "apiKey", "before-rotation");
    const envelope = readStoredConfig().plugins.config["demo-plugin"].apiKey;
    expect(envelope).toMatch(/^enc:v1:/);

    // Simulate the file being copied to a machine whose ~/.superagent-r key is
    // gone: the next read mints a fresh key, so the old envelope is unreadable.
    for (const file of [".secret-key", ".secret-key.bak"]) {
      fs.rmSync(path.join(configDir, file), { force: true });
    }
    _resetSecretStoreForTests();

    expect(() => getPluginConfig("demo-plugin")).not.toThrow();
    expect(getPluginConfig("demo-plugin").apiKey).toBe("");
    // The on-disk document is preserved, not clobbered by the failed read.
    expect(readStoredConfig().plugins.config["demo-plugin"].apiKey).toBe(envelope);
  });

  it("keeps per-plugin config isolated from other plugin ids", () => {
    setPluginConfigValue("plugin-a", "url", "https://a.example");
    setPluginConfigValue("plugin-b", "url", "https://b.example");
    setPluginConfigValue("plugin-b", "enabled", true);

    expect(getPluginConfig("plugin-a")).toEqual({ url: "https://a.example" });
    expect(getPluginConfig("plugin-b")).toEqual({ url: "https://b.example", enabled: true });
    expect(getPluginConfig("plugin-c")).toEqual({});
    expect(Object.keys(readStoredConfig().plugins.config).sort()).toEqual(["plugin-a", "plugin-b"]);
  });

  it("returns a defensive copy, so callers cannot mutate the stored config", () => {
    setPluginConfigValue("demo-plugin", "region", "us");
    const values = getPluginConfig("demo-plugin");
    values.region = "mutated";
    expect(getPluginConfig("demo-plugin").region).toBe("us");
  });

  it("deletes a single key and reports whether anything was removed", () => {
    setPluginConfigValue("demo-plugin", "region", "us");
    setPluginConfigValue("demo-plugin", "apiKey", "sk-live-123");

    expect(deletePluginConfigValue("demo-plugin", "apiKey")).toBe(true);
    expect(getPluginConfig("demo-plugin")).toEqual({ region: "us" });
    const stored = readStoredConfig().plugins.config["demo-plugin"];
    expect(Object.keys(stored)).toEqual(["region"]);
    expect(stored.region).toMatch(/^enc:v1:/);

    // Missing key and unknown plugin both report false without throwing.
    expect(deletePluginConfigValue("demo-plugin", "apiKey")).toBe(false);
    expect(deletePluginConfigValue("unknown-plugin", "region")).toBe(false);
    expect(getPluginConfig("demo-plugin")).toEqual({ region: "us" });
  });

  it("drops the empty plugin bucket after the last key is deleted", () => {
    setPluginConfigValue("demo-plugin", "region", "us");
    expect(deletePluginConfigValue("demo-plugin", "region")).toBe(true);
    expect(getPluginConfig("demo-plugin")).toEqual({});
    expect(readStoredConfig().plugins.config["demo-plugin"]).toBeUndefined();
  });

  it("clears every override for one plugin and leaves the others intact", () => {
    setPluginConfigValue("demo-plugin", "region", "us");
    setPluginConfigValue("demo-plugin", "apiKey", "sk-live-123");
    setPluginConfigValue("other-plugin", "region", "ap");

    expect(clearPluginConfig("demo-plugin")).toBe(true);
    expect(getPluginConfig("demo-plugin")).toEqual({});
    expect(resolvePluginConfig(manifestWithDefaults("demo-plugin", { region: "eu" }))).toEqual({ region: "eu" });
    expect(getPluginConfig("other-plugin")).toEqual({ region: "ap" });
    expect(readStoredConfig().plugins.config["demo-plugin"]).toBeUndefined();

    // Nothing left to clear.
    expect(clearPluginConfig("demo-plugin")).toBe(false);
    expect(clearPluginConfig("missing-plugin")).toBe(false);
  });

  it("ignores a stored value that is not a plain object", () => {
    // The loader only accepts `providers` as the required top-level field; a
    // hand-written config therefore needs an empty providers array to load.
    const raw = {
      providers: [],
      plugins: { config: { "demo-plugin": ["not", "an", "object"], "list-plugin": "nope" } },
    };
    fs.writeFileSync(configFile(), JSON.stringify(raw, null, 2), "utf-8");
    clearModelConfigCache();

    expect(getPluginConfig("demo-plugin")).toEqual({});
    expect(getPluginConfig("list-plugin")).toEqual({});
  });

  it("masks credential-like keys and leaves plain values readable", () => {
    const stored = {
      region: "eu",
      retries: 3,
      enabled: false,
      apiKey: "sk-live-123",
      api_key: "legacy-key-value",
      clientSecret: "s3cr3t-value",
      accessToken: "tok-123",
      dbPassword: "hunter2",
      webhookSignature: "sig-value",
      tags: ["a", "b"],
      limits: { rps: 5 },
    };

    const masked = redactPluginConfig(stored);

    expect(masked.region).toBe("eu");
    expect(masked.retries).toBe("3");
    expect(masked.enabled).toBe("false");
    expect(masked.tags).toBe(JSON.stringify(["a", "b"]));
    expect(masked.limits).toBe(JSON.stringify({ rps: 5 }));

    for (const key of [
      "apiKey",
      "api_key",
      "clientSecret",
      "accessToken",
      "dbPassword",
      "webhookSignature",
    ]) {
      expect(masked[key]).toBe("(set)");
    }

    const serialized = JSON.stringify(masked);
    for (const secret of ["sk-live-123", "legacy-key-value", "s3cr3t-value", "tok-123", "hunter2", "sig-value"]) {
      expect(serialized).not.toContain(secret);
    }

    expect(redactPluginConfig({})).toEqual({});
  });

  it("never touches the real ~/.superagent-r config", () => {
    setPluginConfigValue("demo-plugin", "region", "us");

    // The module must resolve model-config.json inside the temp config dir.
    expect(pathKey(getRootConfigDir())).toBe(pathKey(configDir));
    expect(pathKey(getModelConfigPath())).toBe(pathKey(configFile()));
    expect(pathKey(getModelConfigPath())).not.toBe(
      pathKey(path.join(os.homedir(), ".superagent-r", "model-config.json")),
    );
    expect(fs.existsSync(configFile())).toBe(true);
    // The AES master key is minted inside the isolated dir, never in the real one.
    expect(fs.existsSync(path.join(configDir, ".secret-key"))).toBe(true);
    // Only the isolated dir is written; no plugin webhook log is produced here.
    expect(fs.existsSync(path.join(configDir, "plugins", "webhooks.log"))).toBe(false);
  });
});
