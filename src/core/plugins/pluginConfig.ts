/**
 * Operator-set plugin configuration.
 *
 * Manifest `config.defaults` are the documented fallback; operators override
 * individual keys under `plugins.config.<pluginId>` in model-config.json, the
 * same file every other credential lives in. Values are never read from the
 * environment.
 *
 * String values are encrypted at rest with the AES-256-GCM secret store
 * (`enc:v1:...`), because operator overrides routinely hold API keys and
 * webhook secrets. Numbers, booleans and objects are stored verbatim, and
 * legacy plaintext strings keep working on read and are eagerly re-encrypted
 * the first time they are read. Every read path here (and so
 * `resolvePluginConfig`) returns plaintext.
 */

import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import { decryptSecret, encryptSecret, isEncrypted } from "../config/secretStore.js";
import type { PluginManifest } from "./manifest.js";

export type PluginConfigValues = Record<string, unknown>;

const REDACTED_PATTERN = /(secret|token|password|passwd|signature|private|api[_-]?key|key$|(^|[_-])key($|[_-]))/i;

export function getPluginConfig(pluginId: string): PluginConfigValues {
  try {
    const config = loadModelConfig() as any;
    const values = config?.plugins?.config?.[pluginId];
    if (!values || typeof values !== "object" || Array.isArray(values)) return {};
    // `decryptSecret` passes legacy plaintext through and yields "" for a
    // corrupt envelope or a rotated master key. The "" override keeps the
    // failure closed: the value is masked instead of leaked, and it still
    // overrides (rather than silently delegates to) the manifest default.
    const plaintext: PluginConfigValues = {};
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== "string") {
        plaintext[key] = value;
        continue;
      }
      plaintext[key] = decryptSecret(value);
      // Eager migration: a legacy plaintext string is re-saved through the
      // setter (which encrypts) the first time it is read. Empty strings stay
      // as-is and existing envelopes are skipped, so a read can never nest a
      // second envelope. A failed write must not lose the plaintext read.
      if (value !== "" && !isEncrypted(value)) {
        try {
          setPluginConfigValue(pluginId, key, value);
        } catch {
          // Keep the plaintext read working; the next read retries the migration.
        }
      }
    }
    return plaintext;
  } catch {
    return {};
  }
}

/** Manifest defaults overlaid by operator overrides. */
export function resolvePluginConfig(manifest: PluginManifest): PluginConfigValues {
  return { ...(manifest.config?.defaults || {}), ...getPluginConfig(manifest.id) };
}

export function setPluginConfigValue(pluginId: string, key: string, value: unknown): void {
  // Only strings carry secrets worth hiding; numbers/booleans/objects stay
  // human-readable on disk. `isEncrypted` keeps a re-save from nesting
  // envelopes, and an already-empty string is stored as-is.
  const stored =
    typeof value === "string" && value !== "" && !isEncrypted(value) ? encryptSecret(value) : value;
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.config) config.plugins.config = {};
    if (!config.plugins.config[pluginId]) config.plugins.config[pluginId] = {};
    config.plugins.config[pluginId][key] = stored;
  });
}

export function deletePluginConfigValue(pluginId: string, key: string): boolean {
  let removed = false;
  mutateModelConfig((config: any) => {
    const values = config?.plugins?.config?.[pluginId];
    if (!values || typeof values !== "object" || !Object.hasOwn(values, key)) return;
    delete values[key];
    removed = true;
    if (Object.keys(values).length === 0) delete config.plugins.config[pluginId];
  });
  return removed;
}

export function clearPluginConfig(pluginId: string): boolean {
  let cleared = false;
  mutateModelConfig((config: any) => {
    if (!config?.plugins?.config?.[pluginId]) return;
    delete config.plugins.config[pluginId];
    cleared = true;
  });
  return cleared;
}

/** Mask credential-looking keys for `/plugin config` and `/plugin info`. */
export function redactPluginConfig(values: PluginConfigValues): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (REDACTED_PATTERN.test(key)) masked[key] = "(set)";
    else masked[key] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return masked;
}
