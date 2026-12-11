import fs from "fs";
import path from "path";
import { threadId } from "worker_threads";
import { getModelConfigPath, ensureGlobalConfigDir, getRootConfigDir, ensureProtocol } from "./paths.js";
import { agentLocalStorage } from "../agentLocalStorage.js";

// Per-agent preset overrides (server/T-Line isolation). When enabled, the
// active preset is scoped to the Agent in agentLocalStorage instead of the
// process-global session preset or disk, so concurrent windows/sessions in
// one server process never lock each other to the same preset.
const perAgentPresets = new WeakMap<object, Record<string, any>>();
let perAgentPresetsEnabled = false;

export function enablePerAgentPresets(): void {
  perAgentPresetsEnabled = true;
}

export function setPerAgentPreset(agent: object, mode: string, preset: any): void {
  const bucket = presetBucket(mode as "single");
  let record = perAgentPresets.get(agent);
  if (!record) {
    record = {};
    perAgentPresets.set(agent, record);
  }
  record[bucket] = JSON.parse(JSON.stringify(preset));
  sessionPresetRevision++;
}

export function clearPerAgentPreset(agent: object, mode?: string): void {
  if (mode) {
    const record = perAgentPresets.get(agent);
    if (record) delete record[presetBucket(mode as "single")];
  } else {
    perAgentPresets.delete(agent);
  }
  sessionPresetRevision++;
}

function currentAgent(): object | undefined {
  if (!perAgentPresetsEnabled) return undefined;
  return agentLocalStorage.getStore() as object | undefined;
}

function currentAgentPreset(mode: string): any | undefined {
  const agent = currentAgent();
  if (!agent) return undefined;
  return perAgentPresets.get(agent)?.[presetBucket(mode as "single")];
}

/** True when running inside a per-agent (server/T-Line) preset context.
 *  Callers that would otherwise persist to disk must stay session-only so
 *  one window's preset/provider switch never leaks to other windows. */
export function hasCurrentAgentContext(): boolean {
  return !!currentAgent();
}
import { encryptSecret, decryptSecret, isEncrypted } from "./secretStore.js";
import { validateModelConfig } from "./configSchema.js";
import { normalizeSelfDevConfig } from "./selfdevConfig.js";
import type { SelfDevConfig } from "../selfdev/types.js";
import {
  type ProviderProfile,
  type TierModelConfig,
  type PresetModelsSingle,
  type JSONModelPreset,
  type SystemSettings,
  type McpServerConfig,
  type GlobalModelConfig,
} from "./configTypes.js";
import { DEFAULT_CONFIG } from "./defaultConfig.js";

export * from "./configTypes.js";
export { DEFAULT_CONFIG };

let cachedConfig: GlobalModelConfig | null = null;
let cachedConfigMtimeMs = -1;
let lastStatCheckTime = 0;

let sessionActivePreset: {
  single?: JSONModelPreset<PresetModelsSingle>;
} = {};

/**
 * Monotonic counter bumped whenever the in-memory (session) preset changes.
 * Lets UI layers detect a preset switch that does NOT change the active model
 * (e.g. two presets sharing the same master model) without re-reading disk.
 */
let sessionPresetRevision = 0;

export function getSessionPresetRevision(): number {
  return sessionPresetRevision;
}

function safeMtimeMs(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return -1;
  }
}

let localLockCount = 0;

function getLockPath(configPath: string): string {
  const isVitest = typeof process.env.VITEST !== "undefined";
  const useLockSuffix = isVitest && !process.env.SUPERAGENT_TEST_NO_LOCK_SUFFIX;
  return configPath + ".lock" + (useLockSuffix ? `-${threadId}-${process.pid}` : "");
}

function sleepSync(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const int32 = new Int32Array(sab);
    Atomics.wait(int32, 0, 0, ms);
  } catch (e) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

function acquireLockSync(lockPath: string, timeoutMs: number = 5000): boolean {
  if (localLockCount > 0) {
    localLockCount++;
    return true;
  }

  const start = Date.now();
  const lockTTL = 5000; // 5 seconds
  let attempt = 0;

  while (Date.now() - start < timeoutMs) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, `${process.pid}:${threadId}:${Date.now()}`);
      fs.closeSync(fd);
      localLockCount = 1;
      return true;
    } catch (err: any) {
      if (err.code === "ENOENT") {
        try {
          fs.mkdirSync(path.dirname(lockPath), { recursive: true });
          continue; // Retry immediately after directory creation
        } catch {}
      }
      if (err.code === "EEXIST") {
        try {
          const content = fs.readFileSync(lockPath, "utf-8").trim();
          const parts = content.split(":");
          const lockPid = parseInt(parts[0], 10);
          const lockThreadId = parseInt(parts[1], 10);
          const lockTime = parseInt(parts[2], 10);

          if (!isNaN(lockPid) && !isNaN(lockThreadId) && lockPid === process.pid && lockThreadId === threadId) {
            localLockCount = 1;
            return true;
          }

          let isStale = isNaN(lockTime) || isNaN(lockPid) || isNaN(lockThreadId) || (Date.now() - lockTime) > lockTTL;

          if (!isStale && !isNaN(lockPid) && lockPid !== process.pid) {
            try {
              process.kill(lockPid, 0);
            } catch (e: any) {
              if (e.code === "ESRCH") {
                isStale = true; // Clean up locks held by dead/exited processes instantly
              }
            }
          }

          if (isStale) {
            try {
              fs.unlinkSync(lockPath);
            } catch {}
            // Retry immediately
            continue;
          }
        } catch {
          // stats/read failed, maybe lock deleted or being written
        }
      }

      const delay = Math.min(50 + attempt * 20 + Math.random() * 20, 150);
      if (err.code !== "EEXIST") {
        console.error(`[LOCK DEBUG] Failed to acquire lock at ${lockPath}: ${err.code} - ${err.message}`);
      }
      sleepSync(delay);
      attempt++;
    }
  }

  try {
    const content = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf-8").trim() : "(does not exist)";
    console.error(`[LOCK TIMEOUT DIAGNOSTICS] lockPath: ${lockPath} | currentPid: ${process.pid} | currentThreadId: ${threadId} | localLockCount: ${localLockCount} | lockFileContent: ${content}`);
  } catch (diagErr: any) {
    console.error(`[LOCK TIMEOUT DIAGNOSTICS ERR] failed to read diagnostics: ${diagErr.message}`);
  }

  return false;
}

function releaseLockSync(lockPath: string): void {
  if (localLockCount > 1) {
    localLockCount--;
    return;
  }
  localLockCount = 0;
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore errors on release
  }
}

export function clearModelConfigCache(): void {
  cachedConfig = null;
  cachedConfigMtimeMs = -1;
}

/**
 * Read model-config.json.
 *
 * Reads are lock-free by design. Every writer publishes with
 * `writeConfigAtomically` (unique temp file + rename), so a reader either sees
 * the previous complete document or the next complete document — never a torn
 * one. Taking the exclusive `.lock` here used to make an *interactive* read wait
 * behind any other Superagent process that was writing, and that wait runs on
 * the TUI thread: `acquireLockSync` sleeps 50-150 ms per retry for up to 5 s.
 * The measured result was a frozen input line (866 ms and 4119 ms stalls inside
 * `handleInputChange`) while the agent was completely idle. The lock stays on
 * the write path, where it serializes read-modify-write sequences.
 */
export function loadModelConfig(): GlobalModelConfig {
  const configPath = getModelConfigPath();
  if (cachedConfig) {
    // Throttle disk stats: if checked less than 50ms ago, use cache directly
    const isTest = typeof process.env.VITEST !== "undefined" || typeof process.env.BUN_TEST !== "undefined" || process.env.NODE_ENV === "test";
    const now = Date.now();
    if (!isTest && now - lastStatCheckTime < 50) {
      return cachedConfig;
    }
    lastStatCheckTime = now;
    // Serve the cache only if the file on disk hasn't changed since we cached it.
    // If another process rewrote model-config.json, fall through and reload so we
    // pick up providers/presets we don't know about yet.
    const diskMtime = safeMtimeMs(configPath);
    if (diskMtime === -1 || diskMtime === cachedConfigMtimeMs) {
      return cachedConfig;
    }
  }

  ensureGlobalConfigDir();

  {
    let lastError: any = null;
    const maxLoadAttempts = 5;
    for (let attempt = 0; attempt < maxLoadAttempts; attempt++) {
      try {
        if (fs.existsSync(configPath)) {
          const rawData = fs.readFileSync(configPath, "utf-8");
          const data = rawData.replace(/^\uFEFF/, "");
          if (!data || data.trim() === "") {
            throw new Error("Config file is empty or blank");
          }
          const parsed = JSON.parse(data);
          // Audit fix H7: validate the parsed object at the boundary
          // and surface the result to the next stage. We do NOT
          // throw on partial validation failures — we drop the
          // invalid fields and log a warning, so a typo in one
          // setting doesn't destroy the entire user config.
          const schemaResult = validateModelConfig(parsed);
          if (!schemaResult.ok) {
            console.warn(
              "[model-config] schema validation produced warnings:",
              schemaResult.errors.slice(0, 10).join("; "),
              schemaResult.errors.length > 10
                ? ` (and ${schemaResult.errors.length - 10} more)`
                : ""
            );
          }
          // Basic migrations/fallback validation
          if (!parsed?.providers) {
            // File exists but the providers field is missing/invalid. Back up before touching it.
            try {
              const backupPath = configPath + ".corrupt-" + Date.now();
              fs.copyFileSync(configPath, backupPath);
              pruneConfigBackups(configPath, 5);
              console.warn(`model-config.json had invalid providers field. Backed up to: ${backupPath}`);
            } catch {}
            // Try to recover real providers (with their API keys) from the newest backup
            // that still has them, so we don't silently destroy the user's credentials.
            const recoveredProviders = recoverProvidersFromBackups(configPath);
            const fallbackConfig: GlobalModelConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
            if (recoveredProviders && recoveredProviders.length > 0) {
              fallbackConfig.providers = recoveredProviders;
              console.warn(`[WARNING] model-config.json providers were invalid. Recovered ${recoveredProviders.length} provider profile(s) from a backup.`);
            } else {
              console.warn(`[WARNING] model-config.json providers were invalid and no backup with providers was found. Reset to defaults. Re-add credentials with /login.`);
            }
            if (parsed?.presets) {
              fallbackConfig.presets = parsed.presets;
            }
            if (parsed?.activePresetId) {
              fallbackConfig.activePresetId = parsed.activePresetId;
            }
            if (parsed?.settings) {
              fallbackConfig.settings = parsed.settings;
            }
            cachedConfig = fallbackConfig;
            // saveModelConfig refreshes cachedConfigMtimeMs after writing.
            saveModelConfig(fallbackConfig);
          } else {
            // Validate and repair missing presets / activePresetId (e.g. from older app versions)
            // BACKWARD COMPATIBILITY: `presets.multi` and `activePresetId.multi` are
            // legacy keys from the retired multi-agent mode. They are accepted
            // (never rejected) and dropped from the in-memory document, so the next
            // write persists a single-mode-only file without breaking old configs.
            if (parsed.presets && typeof parsed.presets === "object") {
              const legacyMultiPresets = parsed.presets.multi;
              delete parsed.presets.multi;
              // Configs written before the single-mode preset section existed still
              // carry their presets under `multi`. Fold them into `single` (the
              // master tier becomes the single agent's model) instead of silently
              // resetting the user to the defaults.
              if (!Array.isArray(parsed.presets.single) && Array.isArray(legacyMultiPresets) && legacyMultiPresets.length > 0) {
                parsed.presets.single = legacyMultiPresets.map((preset: any) => {
                  const models = preset?.models && typeof preset.models === "object" ? preset.models : {};
                  const main = models.superagent || models.master;
                  return {
                    id: preset?.id,
                    name: preset?.name,
                    description: preset?.description,
                    models: {
                      superagent: main ? { ...main } : {},
                      subagentDefault: models.subagentDefault ? { ...models.subagentDefault } : {},
                      subagentDetails: models.subagentDetails ? { ...models.subagentDetails } : {},
                    },
                  };
                });
              }
            }
            if (typeof parsed.activePresetId === "string") {
              parsed.activePresetId = { single: parsed.activePresetId };
            } else if (parsed.activePresetId && typeof parsed.activePresetId === "object") {
              const legacyMultiId = parsed.activePresetId.multi;
              delete parsed.activePresetId.multi;
              if (typeof parsed.activePresetId.single !== "string" && typeof legacyMultiId === "string") {
                parsed.activePresetId.single = legacyMultiId;
              }
            }
            if (!parsed.presets || !parsed.presets.single) {
              parsed.presets = JSON.parse(JSON.stringify(DEFAULT_CONFIG.presets));
            }
            if (!parsed.activePresetId || !parsed.activePresetId.single) {
              parsed.activePresetId = JSON.parse(JSON.stringify(DEFAULT_CONFIG.activePresetId));
            }

            // Repair stale providerProfileIds: if a preset references a non-existent provider,
            // replace it with a valid provider that has an API key (or the first provider).
            const providerIds = new Set((parsed.providers || []).map((p: any) => p.id));
            const firstProviderWithKey = (parsed.providers || []).find(
              (p: any) => p.apiKey && p.apiKey.trim() !== ""
            );
            const fallbackProviderId = firstProviderWithKey?.id || parsed.providers?.[0]?.id || "";

            if (fallbackProviderId) {
              let repaired = false;
              const presetsList = parsed.presets?.single as any[] | undefined;
              if (presetsList) {
                for (const preset of presetsList) {
                  if (!preset?.models) continue;
                  const models = preset.models;
                  const tierKeys = ["superagent", "subagentDefault"];
                  for (const key of tierKeys) {
                    if (models[key]?.providerProfileId && !providerIds.has(models[key].providerProfileId)) {
                      models[key].providerProfileId = fallbackProviderId;
                      repaired = true;
                    }
                  }
                  if (models.subagentDetails) {
                    for (const subKey of Object.keys(models.subagentDetails)) {
                      if (models.subagentDetails[subKey]?.providerProfileId && !providerIds.has(models.subagentDetails[subKey].providerProfileId)) {
                        models.subagentDetails[subKey].providerProfileId = fallbackProviderId;
                        repaired = true;
                      }
                    }
                  }
                }
              }
              if (repaired) {
                try {
                  writeConfigAtomically(configPath, parsed);
                } catch {
                  // Ignore repair write errors
                }
              }
            }

            cachedConfig = parsed;
            cachedConfigMtimeMs = safeMtimeMs(configPath);

            // Audit fix C2: decrypt any `apiKey` that was encrypted at
            // rest. We do this AFTER parse and BEFORE the cache is
            // returned to callers, so every downstream reader sees
            // plaintext and never has to think about encryption.
            // Backwards compat: plaintext values pass through untouched.
            if (cachedConfig && Array.isArray(cachedConfig.providers)) {
              for (const p of cachedConfig.providers) {
                if (p && typeof (p as ProviderProfile).apiKey === "string") {
                  const rawVal = (p as ProviderProfile).apiKey;
                  if (rawVal.startsWith("enc:v1:")) {
                    const dec = decryptSecret(rawVal);
                    if (dec) {
                      (p as ProviderProfile).apiKey = dec;
                    } else {
                      // Decryption failed: preserve raw ciphertext to prevent wiping on disk
                      (p as any)._rawEncryptedApiKey = rawVal;
                      (p as ProviderProfile).apiKey = "";
                    }
                  }
                }
              }
            }

            // Auto-recovery: if all providers have empty keys, restore from newest backup
            const hasAnyKey = (cachedConfig?.providers || []).some(
              (p: any) => p.apiKey && typeof p.apiKey === "string" && p.apiKey.trim() !== ""
            );
            if (!hasAnyKey && (cachedConfig?.providers || []).length > 0) {
              const rec = recoverProvidersFromBackups(configPath);
              if (rec && rec.length > 0) {
                const recMap = new Map(rec.map((rp) => [rp.id, rp]));
                let restored = 0;
                for (const p of (cachedConfig?.providers || [])) {
                  const match = recMap.get(p.id);
                  if (match?.apiKey && match.apiKey.trim() !== "" && (!p.apiKey || p.apiKey.trim() === "")) {
                    const plain = match.apiKey.startsWith("enc:v1:") ? decryptSecret(match.apiKey) : match.apiKey;
                    if (plain) {
                      p.apiKey = plain;
                      delete (p as any)._rawEncryptedApiKey;
                      restored++;
                    } else if (match.apiKey.startsWith("enc:v1:")) {
                      (p as any)._rawEncryptedApiKey = match.apiKey;
                    }
                  }
                }
                if (restored > 0) {
                  console.warn(`[WARNING] Auto-recovered ${restored} provider credential(s) from backup.`);
                  try {
                    writeConfigAtomically(configPath, cachedConfig!);
                    cachedConfigMtimeMs = safeMtimeMs(configPath);
                  } catch {}
                }
              }
            }

            // Repair provider baseUrls missing protocol prefix (e.g. "ai.genzx.id/v1" → "https://ai.genzx.id/v1")
            let baseUrlRepaired = false;
            for (const p of (parsed.providers || [])) {
              if (p.baseUrl && typeof p.baseUrl === "string" && p.baseUrl.trim() !== "") {
                const normalized = ensureProtocol(p.baseUrl);
                if (normalized !== p.baseUrl) {
                  p.baseUrl = normalized;
                  baseUrlRepaired = true;
                }
              }
            }
            if (baseUrlRepaired) {
              try {
                writeConfigAtomically(configPath, parsed);
                cachedConfigMtimeMs = safeMtimeMs(configPath);
              } catch {
                // Ignore repair write errors
              }
            }
          }
          return cachedConfig!;
        } else {
          // File doesn't exist yet. Since we successfully acquired the lock and it's not
          // being written by another process, it simply doesn't exist. Break early to
          // avoid unnecessary sleep/retry delay loops.
          break;
        }
      } catch (error: any) {
        lastError = error;
        if (attempt < maxLoadAttempts - 1) {
          // Writers publish by rename, so a failed parse is either a corrupt
          // file or the rare non-atomic fallback copy. Keep the retry window
          // short: this path can run on the interactive TUI thread.
          const waitMs = Math.min(20 + attempt * 20, 60);
          sleepSync(waitMs);
          continue;
        }
      }
    }

    if (lastError) {
      console.error("Error reading model-config.json after retries:", lastError);
    }

    const fileExists = fs.existsSync(configPath);

    // Back up the corrupted file before overwriting with defaults
    if (fileExists) {
      try {
        const backupPath = configPath + ".corrupt-" + Date.now();
        fs.copyFileSync(configPath, backupPath);
        pruneConfigBackups(configPath, 5);
        console.warn(`model-config.json was corrupted. Backed up to: ${backupPath}`);
      } catch {}
    }

    // Attempt config-level recovery from backups
    const recoveredConfig = recoverConfigFromBackups(configPath);
    if (recoveredConfig) {
      console.warn(`[WARNING] model-config.json recovered from a backup.`);
      cachedConfig = recoveredConfig;
      if (!fileExists) {
        saveModelConfig(recoveredConfig);
      }
      return cachedConfig;
    }

    // Fallback to default — do NOT set cachedConfig until save succeeds
    const defaultConfig: GlobalModelConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    if (!fileExists) {
      const saveResult = saveModelConfig(defaultConfig);
      if (saveResult) {
        cachedConfig = defaultConfig;
      } else {
        // Save failed (e.g. directory creation failed). Set cache anyway so the app
        // can still function in-memory, but log a critical warning.
        cachedConfig = defaultConfig;
        cachedConfigMtimeMs = -1;
        console.error("CRITICAL: Failed to persist model-config.json to disk. Credentials will be lost on restart. Check permissions for: " + getRootConfigDir());
      }
    } else {
      console.warn("[WARNING] model-config.json exists but is unreadable/corrupt. Falling back to defaults in-memory to prevent overwriting user config.");
      cachedConfig = defaultConfig;
      cachedConfigMtimeMs = -1;
    }
    return cachedConfig!;
  }
}

/**
 * Scan model-config.json backups (.corrupt-* and .tmp) newest-first and return the
 * first valid config object parsed, so we can recover settings, presets, and providers.
 */
function recoverConfigFromBackups(configPath: string): GlobalModelConfig | null {
  try {
    const dir = configPath.substring(0, Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")));
    const base = configPath.substring(Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")) + 1);
    if (!dir || !fs.existsSync(dir)) return null;
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(base + ".corrupt-") || f === base + ".bak")
      .map((f) => ({ full: dir + "/" + f, mtime: safeMtimeMs(dir + "/" + f) }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const c of candidates) {
      try {
        const raw = fs.readFileSync(c.full, "utf-8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.providers) && parsed.providers.length > 0) {
          return parsed;
        }
      } catch {
        // Skip unreadable/invalid backup
      }
    }
  } catch {
    // Ignore recovery errors
  }
  return null;
}

/**
 * Scan model-config.json backups (.corrupt-* and .bak) newest-first and return the
 * first valid providers array with API keys found.
 */
function recoverProvidersFromBackups(configPath: string): ProviderProfile[] | null {
  try {
    const dir = configPath.substring(0, Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")));
    const base = configPath.substring(Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")) + 1);
    if (!dir || !fs.existsSync(dir)) return null;
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(base + ".corrupt-") || f === base + ".bak")
      .map((f) => ({ full: dir + "/" + f, mtime: safeMtimeMs(dir + "/" + f) }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const c of candidates) {
      try {
        const raw = fs.readFileSync(c.full, "utf-8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.providers) && parsed.providers.length > 0) {
          const hasKey = parsed.providers.some((p: any) => p?.apiKey && typeof p.apiKey === "string" && p.apiKey.trim() !== "");
          if (hasKey) return parsed.providers;
        }
      } catch {}
    }
  } catch {}
  return null;
}

export function pruneConfigBackups(configPath: string, maxKeep: number = 5): void {
  try {
    const dir = configPath.substring(0, Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")));
    const base = configPath.substring(Math.max(configPath.lastIndexOf("/"), configPath.lastIndexOf("\\")) + 1);
    if (!dir || !fs.existsSync(dir)) return;
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(base + ".corrupt-"))
      .map((f) => ({ full: dir + "/" + f, mtime: safeMtimeMs(dir + "/" + f) }))
      .sort((a, b) => b.mtime - a.mtime);
    for (let i = maxKeep; i < candidates.length; i++) {
      try { fs.unlinkSync(candidates[i].full); } catch {}
    }
  } catch {}
}

/**
 * Merge in-memory providers with on-disk providers.
 * Preserves disk providers missing from memory, and preserves non-empty on-disk keys
 * if in-memory has an empty apiKey (protects against clobbering valid credentials).
 */
function mergeProvidersWithDisk(config: GlobalModelConfig, configPath: string): void {
  try {
    if (!fs.existsSync(configPath)) return;
    const raw = fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const onDisk = JSON.parse(raw);
    if (!Array.isArray(onDisk?.providers)) return;
    const inMemoryMap = new Map((config.providers || []).map((p) => [p.id, p]));
    for (const diskProvider of onDisk.providers as ProviderProfile[]) {
      if (!diskProvider?.id) continue;
      const memProvider = inMemoryMap.get(diskProvider.id);
      if (!memProvider) {
        config.providers.push(diskProvider);
      } else if ((!memProvider.apiKey || memProvider.apiKey.trim() === "") && diskProvider.apiKey && diskProvider.apiKey.trim() !== "") {
        memProvider.apiKey = diskProvider.apiKey;
      }
    }
  } catch {}
}

function mergePresetsWithDisk(config: GlobalModelConfig, configPath: string): void {
  try {
    if (!fs.existsSync(configPath)) return;
    const raw = fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const onDisk = JSON.parse(raw);
    if (!onDisk?.presets) return;
    // Legacy `presets.multi` sections are ignored (multi-agent mode retired).
    const diskList = onDisk.presets?.single;
    if (!Array.isArray(diskList) || !config.presets) return;
    const memList = config.presets.single as any[] | undefined;
    if (!Array.isArray(memList)) return;
    const memIds = new Set(memList.map((p) => p?.id));
    for (const diskPreset of diskList) {
      if (diskPreset?.id && !memIds.has(diskPreset.id)) memList.push(diskPreset);
    }
  } catch {}
}

function writeConfigAtomically(configPath: string, config: GlobalModelConfig): void {
  ensureGlobalConfigDir();
  // BACKWARD COMPATIBILITY: strip legacy multi-mode keys from in-memory
  // documents (they may have been carried over from an old config file) so a
  // write always persists a clean single-mode document.
  const sanitized: GlobalModelConfig = {
    ...config,
    presets: config.presets ? ({ single: config.presets.single } as GlobalModelConfig["presets"]) : config.presets,
    activePresetId: config.activePresetId
      ? ({ single: config.activePresetId.single } as GlobalModelConfig["activePresetId"])
      : config.activePresetId,
  };
  const toWrite: GlobalModelConfig = {
    ...sanitized,
    providers: Array.isArray(config.providers)
      ? config.providers.map((p) => {
          if (!p || typeof (p as ProviderProfile).apiKey !== "string") return p;
          const raw = (p as ProviderProfile).apiKey;
          const rawEnc = (p as any)._rawEncryptedApiKey;
          if (!raw && rawEnc && isEncrypted(rawEnc)) return { ...p, apiKey: rawEnc };
          if (!raw || isEncrypted(raw)) return p;
          return { ...p, apiKey: encryptSecret(raw) };
        })
      : config.providers,
  };
  const serialized = JSON.stringify(toWrite, null, 2);
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, "utf-8");

  const MAX_RETRIES = 5;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      try {
        fs.renameSync(tmpPath, configPath);
        try { fs.copyFileSync(configPath, configPath + ".bak"); } catch {}
        return;
      } catch (renameErr: any) {
        fs.copyFileSync(tmpPath, configPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        try { fs.copyFileSync(configPath, configPath + ".bak"); } catch {}
        return;
      }
    } catch (renameErr: any) {
      const canRetry = attempt < MAX_RETRIES && (renameErr?.code === "EPERM" || renameErr?.code === "EBUSY" || renameErr?.code === "ENOENT");
      if (renameErr?.code === "ENOENT") {
        try {
          ensureGlobalConfigDir();
          if (!fs.existsSync(tmpPath)) {
            fs.writeFileSync(tmpPath, serialized, "utf-8");
          }
          fs.copyFileSync(tmpPath, configPath);
          try { fs.unlinkSync(tmpPath); } catch {}
          return;
        } catch {}
      }
      if (canRetry) {
        try {
          ensureGlobalConfigDir();
          if (!fs.existsSync(tmpPath)) {
            fs.writeFileSync(tmpPath, serialized, "utf-8");
          }
        } catch {}
        const waitMs = (attempt + 1) * 50;
        sleepSync(waitMs);
        continue;
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      throw renameErr;
    }
  }
}

export function saveModelConfig(
  config: GlobalModelConfig,
  options: { mergeProviders?: boolean; mergePresets?: boolean } = {}
): boolean {
  const { mergeProviders = true, mergePresets = true } = options;
  const configPath = getModelConfigPath();
  ensureGlobalConfigDir();
  const lockPath = getLockPath(configPath);
  const hasLock = acquireLockSync(lockPath);
  if (!hasLock) {
    console.error("CRITICAL: Could not acquire lock to save model-config.json");
    return false;
  }

  try {
    // Guard against stale-snapshot overwrites: if another process added providers or
    // presets since this config was loaded, preserve them instead of clobbering the file.
    if (mergeProviders && Array.isArray(config.providers)) {
      mergeProvidersWithDisk(config, configPath);
    }
    if (mergePresets && config.presets) {
      mergePresetsWithDisk(config, configPath);
    }

    writeConfigAtomically(configPath, config);

    cachedConfig = config;
    cachedConfigMtimeMs = safeMtimeMs(configPath);
    return true;
  } catch (error) {
    console.error("Error writing model-config.json:", error);
    return false;
  } finally {
    releaseLockSync(lockPath);
  }
}

export function getProviders(): ProviderProfile[] {
  return loadModelConfig().providers;
}

export function addProvider(profile: ProviderProfile): void {
  if (profile.baseUrl) {
    profile.baseUrl = ensureProtocol(profile.baseUrl);
  }
  // Note: we do NOT validate apiKey here. Empty keys are valid storage state
  // (e.g. legacy configs, OAuth providers awaiting refresh). Validation lives
  // in getConfiguredProviders().hasValidKey so callers can decide how to react.
  mutateModelConfig((config) => {
    const index = config.providers.findIndex((p) => p.id === profile.id);
    if (index !== -1) {
      config.providers[index] = profile;
    } else {
      config.providers.push(profile);
    }
  });
}

export function removeProvider(id: string): void {
  // Explicit deletion: bypass provider merge guard so removed provider stays deleted.
  mutateModelConfig((config) => {
    config.providers = config.providers.filter((p) => p.id !== id);
  }, { mergeProviders: false });
}

/**
 * Get system settings with defaults filled in for any missing fields.
 */
export function getSettings(): SystemSettings {
  const config = loadModelConfig();
  const s: Partial<SystemSettings> = config.settings || {};

  const rmemoryProvider = s.rmemoryEmbeddingProvider ?? "local";
  let rmemoryModel = s.rmemoryEmbeddingModel;
  let rmemoryDims = s.rmemoryEmbeddingDimensions;
  if (rmemoryProvider === "local") {
    if (!rmemoryModel || rmemoryModel.startsWith("text-embedding-")) {
      rmemoryModel = "onnx-community/embeddinggemma-300m-ONNX";
      rmemoryDims = 768;
    }
  } else if (rmemoryProvider === "openai") {
    if (!rmemoryModel || rmemoryModel.includes("Xenova")) {
      rmemoryModel = "text-embedding-3-small";
      rmemoryDims = 1536;
    }
  }

    return {
      selfdev: normalizeSelfDevConfig(s.selfdev),
      concurrencyLimit: s.concurrencyLimit ?? 0,
      rateLimitRpm: s.rateLimitRpm ?? 60,
      rateLimitCapacity: s.rateLimitCapacity ?? 60,
      disableStreaming: s.disableStreaming ?? false,
      contextWindowLimit: s.contextWindowLimit ?? 0,
      contextWorkingLimit: s.contextWorkingLimit ?? 0,
      promptContextBudget: s.promptContextBudget ?? 8000,
      timeContextEnabled: s.timeContextEnabled ?? true,
      maxIterations: s.maxIterations ?? 0,
      loopStagnationHintAt: Number.isFinite(s.loopStagnationHintAt) && s.loopStagnationHintAt! > 0 ? Math.floor(s.loopStagnationHintAt!) : 8,
      loopStagnationStopAt: Number.isFinite(s.loopStagnationStopAt) && s.loopStagnationStopAt! > 0 ? Math.floor(s.loopStagnationStopAt!) : 16,
      loopResultClassLimit: Number.isFinite(s.loopResultClassLimit) && s.loopResultClassLimit! > 0 ? Math.floor(s.loopResultClassLimit!) : 6,
      simpleTaskFileThreshold: s.simpleTaskFileThreshold ?? 3,
      simpleTaskKeywords: s.simpleTaskKeywords ?? ['lanjut', 'coba', 'go ahead', 'proceed', 'try', 'run', 'execute', 'ok', 'yes', 'y'],
      classifierEnabled: s.classifierEnabled ?? false,
      classifierConfidenceThreshold: s.classifierConfidenceThreshold ?? "high",
      modeRouterEnabled: s.modeRouterEnabled ?? true,
      modeRouterModelTier: s.modeRouterModelTier ?? undefined,
      classifierKeywords: s.classifierKeywords ?? {},
      rmemoryGatewayUrl: s.rmemoryGatewayUrl ?? "http://127.0.0.1:8420",
      rmemoryGatewayApiKey: s.rmemoryGatewayApiKey ?? "",
      rmemoryServiceId: s.rmemoryServiceId ?? "default",
      enableRmemory: s.enableRmemory ?? true,
      rmemoryEmbeddingProvider: rmemoryProvider,
      rmemoryEmbeddingModel: rmemoryModel,
      rmemoryEmbeddingDimensions: rmemoryDims ?? 768,
    maxProcsVisible: s.maxProcsVisible ?? 3,
    maxSubagentsVisible: s.maxSubagentsVisible ?? 3,
    hideTimeline: s.hideTimeline ?? true,
    hideMcpActivity: s.hideMcpActivity ?? true,
    teamCoordination: s.teamCoordination ?? true,
    teamLeaseMs: s.teamLeaseMs ?? 600000,
    teamMaxMembers: s.teamMaxMembers ?? 6,
    enableAdvisor: s.enableAdvisor ?? true,
    promptLogLevel: s.promptLogLevel,
    enablePostTurnSummary: s.enablePostTurnSummary ?? false,
    advisorWarningThreshold: s.advisorWarningThreshold ?? 3,
    advisorPauseThreshold: s.advisorPauseThreshold ?? 5,
    advisorErrorThreshold: s.advisorErrorThreshold ?? 5,
    advisorAdaptiveScaling: s.advisorAdaptiveScaling ?? true,
    advisorPatternMemory: s.advisorPatternMemory ?? true,
    advisorReadRepeatWindow: s.advisorReadRepeatWindow ?? 4,
    skipStartupPrompt: s.skipStartupPrompt ?? false,
    motionPiperBin: s.motionPiperBin,
    motionPiperModel: s.motionPiperModel,
    motionMaxRenderers: s.motionMaxRenderers,
    guidelines: { fastPathRulesLines: s.guidelines?.fastPathRulesLines ?? 40 },
  };
}

/**
 * Update one or more settings and persist to model-config.json.
 */
export function updateSettings(updates: Partial<SystemSettings>): void {
  const config = loadModelConfig();
  if (!config.settings) {
    config.settings = { ...DEFAULT_CONFIG.settings! };
  }
  const nextSettings = { ...config.settings, ...updates };
  if (Object.hasOwn(updates, "selfdev")) {
    nextSettings.selfdev = normalizeSelfDevConfig(updates.selfdev);
  }
  if (JSON.stringify(nextSettings) === JSON.stringify(config.settings)) {
    return;
  }
  config.settings = nextSettings;
  saveModelConfig(config);
}

/**
 * The retired multi-agent mode exposed a "force single-agent" suppression flag
 * (`getSingleAgentMode`/`setSingleAgentMode`). Single-agent is now the only
 * execution mode, so the flag has no effect. The legacy `settings.singleAgentMode`
 * key is still accepted in existing config files (unknown settings keys pass
 * through the schema untouched) but is no longer read by the runtime.
 */

export function getPresets(mode: "single" = "single") {
  return loadModelConfig().presets[mode];
}

/**
 * Reload latest config from disk, apply a mutation, then persist in one save.
 * Use this for provider/model/preset writes that would otherwise do read-mutate-save
 * on a possibly stale cached snapshot.
 */
export function mutateModelConfig(
  mutator: (config: GlobalModelConfig) => void,
  options?: Parameters<typeof saveModelConfig>[1]
): void {
  clearModelConfigCache();
  const config = loadModelConfig();
  mutator(config);
  if (!saveModelConfig(config, options)) {
    throw new Error("Failed to save model config to disk. Check permissions for: " + getRootConfigDir());
  }
}

/**
 * Multi-agent mode is retired. Preset storage has one bucket ("single"), so a
 * legacy caller that still passes a mode string resolves to it instead of
 * indexing a bucket that no longer exists.
 */
function presetBucket(_mode?: string): "single" {
  return "single";
}

export function savePreset<T>(legacyMode: "single" = "single", preset: JSONModelPreset<T>): void {
  const mode = presetBucket(legacyMode);
  mutateModelConfig((config) => {
    const presetsList = config.presets[mode] as any[];
    const index = presetsList.findIndex((p) => p.id === preset.id);
    if (index !== -1) {
      presetsList[index] = preset;
    } else {
      presetsList.push(preset);
    }
  });
  if (sessionActivePreset[mode]?.id === preset.id) {
    delete sessionActivePreset[mode];
    sessionPresetRevision++;
  }
  const agent = currentAgent();
  if (agent && perAgentPresets.get(agent)?.[mode]?.id === preset.id) {
    clearPerAgentPreset(agent, mode);
  }
}

export function deletePreset(legacyMode: "single" = "single", id: string): void {
  const mode = presetBucket(legacyMode);
  // Reload from disk first so we delete against the current on-disk preset set.
  mutateModelConfig((config) => {
    config.presets[mode] = (config.presets[mode] as any[]).filter((p) => p.id !== id);
  }, { mergePresets: false });
  if (sessionActivePreset[mode]?.id === id) {
    delete sessionActivePreset[mode];
    sessionPresetRevision++;
  }
  const agent = currentAgent();
  if (agent && perAgentPresets.get(agent)?.[mode]?.id === id) {
    clearPerAgentPreset(agent, mode);
  }
}

export function getActivePresetId(legacyMode: "single" = "single"): string {
  const mode = presetBucket(legacyMode);
  const agentPreset = currentAgentPreset(mode);
  if (agentPreset) {
    return agentPreset.id;
  }
  if (sessionActivePreset[mode]) {
    return sessionActivePreset[mode].id;
  }
  const config = loadModelConfig();
  return config.activePresetId?.[mode] || DEFAULT_CONFIG.activePresetId[mode];
}

export function setActivePresetId(legacyMode: "single" = "single", id: string): void {
  const mode = presetBucket(legacyMode);
  const agent = currentAgent();
  if (agent) {
    const config = loadModelConfig();
    const preset = (config.presets?.[mode] as any[] | undefined)?.find(
      (p) => p.id === id || p.name?.toLowerCase() === id.toLowerCase()
    );
    if (preset) {
      setPerAgentPreset(agent, mode, preset);
    } else {
      clearPerAgentPreset(agent, mode);
    }
    return;
  }
  mutateModelConfig((config) => {
    config.activePresetId[mode] = id;
  });
  delete sessionActivePreset[mode];
  sessionPresetRevision++;
}

export function setActivePreset<T>(mode: "single" = "single", preset: JSONModelPreset<T>): void {
  const agent = currentAgent();
  if (agent) {
    setPerAgentPreset(agent, mode, preset);
    return;
  }
  sessionActivePreset[mode] = JSON.parse(JSON.stringify(preset));
  sessionPresetRevision++;
}

export function saveSessionPreset<T>(mode: "single" = "single", preset: JSONModelPreset<T>): void {
  const agent = currentAgent();
  if (agent) {
    setPerAgentPreset(agent, mode, preset);
    return;
  }
  sessionActivePreset[mode] = JSON.parse(JSON.stringify(preset));
  sessionPresetRevision++;
}

export function clearSessionActivePreset(mode?: "single"): void {
  const agent = currentAgent();
  if (agent) {
    clearPerAgentPreset(agent, mode);
    return;
  }
  if (mode) {
    delete sessionActivePreset[mode];
  } else {
    sessionActivePreset = {};
  }
  sessionPresetRevision++;
}

export function getActivePreset<T>(legacyMode: "single" = "single"): JSONModelPreset<T> {
  const mode = presetBucket(legacyMode);
  const agentPreset = currentAgentPreset(mode);
  if (agentPreset) {
    return JSON.parse(JSON.stringify(agentPreset)) as any;
  }
  if (sessionActivePreset[mode]) {
    return sessionActivePreset[mode] as any;
  }
  const config = loadModelConfig();
  const activeId = getActivePresetId(mode);
  const presetsList = config.presets?.[mode] as any[] | undefined;
  let preset: any;
  if (presetsList) {
    preset = presetsList.find((p) => p.id === activeId);
  }
  if (!preset && presetsList && presetsList.length > 0) {
    preset = presetsList[0];
  }
  if (!preset) {
    preset = JSON.parse(JSON.stringify(DEFAULT_CONFIG.presets[mode][0]));
  }
  return JSON.parse(JSON.stringify(preset)) as any;
}

export function getActiveConfigAudit(overrideMode?: "single"): string {
  const mode = overrideMode || "single";
  const preset = getActivePreset<any>(mode);

  let lines = [
    `│ ✦ Active Preset   : ${preset.name} (${mode}-agent mode)`
  ];

  const m = preset.models;
  lines.push(`│ ✦ Superagent      : ${m.superagent?.providerProfileId || "(default)"} ➔ ${m.superagent?.model || "(not set)"}`);
  lines.push(`│ ✦ Subagent Default: ${m.subagentDefault?.providerProfileId || "(default)"} ➔ ${m.subagentDefault?.model || "(not set)"}`);
  if (m.subagentDetails && Object.keys(m.subagentDetails).length > 0) {
    for (const [t, cfg] of Object.entries(m.subagentDetails)) {
      lines.push(`│ ✦ Subagent (${t}): ${(cfg as any).providerProfileId} ➔ ${(cfg as any).model}`);
    }
  }
  return lines.join("\n");
}

/**
 * Get model info for display purposes from JSON config.
 * Returns formatted model strings for each tier.
 */
export function getModelInfoForDisplay(): {
  activeProvider: string;
  superagent: string;
  subagentDefault: string;
  subagentDetails: Record<string, string>;
} {
  const preset = getActivePreset<any>("single");
  const config = loadModelConfig();
  const models = preset.models || {};

  // Get active provider from the main tier config
  const mainTier = models.superagent;
  const activeProvider = mainTier?.providerProfileId || "";

  const formatModel = (tier: any): string => {
    if (!tier?.model) return "(use default)";
    if (tier.providerProfileId) {
      const profile = config.providers.find(p => p.id === tier.providerProfileId);
      if (profile) {
        return `${profile.provider}@${tier.model}`;
      }
    }
    return tier.model;
  };

  const subagentDetails: Record<string, string> = {};
  if (models.subagentDetails) {
    for (const [type, cfg] of Object.entries(models.subagentDetails)) {
      if (cfg && typeof cfg === "object" && "model" in cfg) {
        subagentDetails[type] = formatModel(cfg);
      }
    }
  }

  return {
    activeProvider,
    superagent: formatModel(models.superagent),
    subagentDefault: formatModel(models.subagentDefault),
    subagentDetails,
  };
}

export * from "./trustedDirs.js";
