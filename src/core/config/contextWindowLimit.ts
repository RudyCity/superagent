import fs from "fs";
import path from "path";
import { getStaticModelLimit } from "../model_limits.js";
import { getRootConfigDir } from "./paths.js";
import { getSettings } from "./jsonConfig.js";
import { saveModelCachesToDb, getModelCachesFromDb } from "../storage/historyCaches.js";

let legacyCacheMigrated = false;

/** Cached context limits below this are treated as provider misreports. */
const MIN_TRUSTED_CONTEXT_LIMIT = 16384;
/** Fallback context window when no reliable data exists. */
const DEFAULT_CONTEXT_WINDOW_LIMIT = 256000;

export function updateCachedModelLimit(model: string, limit: number): void {
  if (!model || !limit || limit <= 0) return;
  const cleanModel = model.includes("@") ? model.substring(model.indexOf("@") + 1) : model;
  try {
    const existingCache = getModelCachesFromDb();
    existingCache[cleanModel] = limit;
    saveModelCachesToDb(existingCache);
  } catch {
    // Ignore cache write errors
  }
}

export function loadModelsCacheWithMigration(): Record<string, number> {
  const dbCache = getModelCachesFromDb();
  if (legacyCacheMigrated) {
    return dbCache;
  }
  legacyCacheMigrated = true;
  try {
    const cachePath = path.join(getRootConfigDir(), "models_cache.json");
    if (fs.existsSync(cachePath)) {
      try {
        const legacyCache = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Record<string, number>;
        if (legacyCache && typeof legacyCache === "object") {
          const merged = { ...legacyCache, ...dbCache };
          saveModelCachesToDb(merged);
          fs.unlinkSync(cachePath);
          return merged;
        }
      } catch {}
    }
  } catch {}
  return dbCache;
}

export function getContextWindowLimit(model: string): number {
  // 1. JSON config override (centralized settings)
  const jsonLimit = getSettings().contextWindowLimit;
  if (jsonLimit > 0) return jsonLimit;

  // Clean provider prefix (e.g. "dddd@claude-sonnet" -> "claude-sonnet")
  const cleanModel = model.includes("@") ? model.substring(model.indexOf("@") + 1) : model;

  // 2. Read from SQLite model_caches
  try {
    const cache = loadModelsCacheWithMigration();
    if (cache && typeof cache[cleanModel] === "number") {
      const cachedVal = cache[cleanModel];
      const staticLimit = getStaticModelLimit(cleanModel);
      // Guard against unreasonably small cached values (e.g. 8192 misreported
      // by a provider's /models endpoint for a known model). Prefer static lookup
      // over a cached value below the minimum trusted threshold.
      // For unknown/custom models, if cachedVal is at least 1024, respect the server's reported limit.
      if (cachedVal < MIN_TRUSTED_CONTEXT_LIMIT) {
        if (staticLimit !== null) {
          return staticLimit;
        }
        return DEFAULT_CONTEXT_WINDOW_LIMIT;
      }
      if ((cachedVal === 128000 || cachedVal === 131072 || cachedVal === 200000) && staticLimit !== null && staticLimit > cachedVal) {
        return staticLimit;
      }
      return cachedVal;
    }
  } catch (err) {
    // Ignore cache read errors
  }

  // 3. Fallback to rich static lookup
  const staticLimit = getStaticModelLimit(cleanModel);
  if (staticLimit !== null) {
    return staticLimit;
  }

  // Default fallback
  return DEFAULT_CONTEXT_WINDOW_LIMIT;
}
