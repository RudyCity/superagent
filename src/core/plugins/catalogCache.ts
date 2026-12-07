/**
 * Local cache for remote (http/https) static catalog indexes.
 *
 * A catalog source is either a local file/folder index (always read fresh) or a
 * read-only http(s) URL. Remote indexes are cached so a flaky host or a brief
 * offline window does not hide a catalog the operator already fetched:
 *
 * - `<config root>/plugins.catalog-cache.json` holds `{ version, entries[] }`.
 * - An entry is `{ url, text, fetchedAt, bytes }`.
 * - A fresh entry (default TTL 60 min) is served without touching the network.
 * - A stale entry is served only as a fallback when the fetch fails; the loader
 *   adds a warning so the operator knows the index may be old.
 *
 * Bounds: at most `MAX_CACHED_SOURCES` remote indexes and `MAX_CACHED_BYTES`
 * total for the whole file; the oldest entries are evicted first. Reads never
 * throw: a missing or corrupt cache file behaves like an empty cache. Writes are
 * atomic (temp file + rename) and never escape the configured config root.
 *
 * The cache stores the index text byte for byte, so signatures over remote
 * indexes keep verifying from cache exactly as they do from the network.
 */

import fs from "node:fs";
import path from "node:path";
import { ensureGlobalConfigDir, getRootConfigDir } from "../config/paths.js";

export const CATALOG_CACHE_FILE = "plugins.catalog-cache.json";
export const CATALOG_CACHE_VERSION = 1;
/** Remote indexes are considered fresh for one hour by default. */
export const DEFAULT_CATALOG_CACHE_TTL_MS = 60 * 60 * 1000;
/** Hard cap on cached sources; the oldest entry is evicted first. */
export const MAX_CACHED_CATALOG_SOURCES = 32;
/** Hard cap on the serialized cache file (2 MiB). */
export const MAX_CATALOG_CACHE_BYTES = 2 * 1024 * 1024;

export interface CatalogCacheEntry {
  url: string;
  text: string;
  fetchedAt: number;
  bytes: number;
}

export interface CatalogCache {
  version: number;
  entries: CatalogCacheEntry[];
}

export interface CachedCatalogText {
  url: string;
  text: string;
  fetchedAt: number;
  ageMs: number;
  fresh: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Absolute cache path; always derived from the configured config root. */
export function catalogCachePath(): string {
  return path.join(getRootConfigDir(), CATALOG_CACHE_FILE);
}

/** True for indexes that may be cached (remote URLs); local paths never are. */
export function isCacheableCatalogSource(source: string): boolean {
  return typeof source === "string" && /^https?:\/\//i.test(source.trim());
}

function emptyCache(): CatalogCache {
  return { version: CATALOG_CACHE_VERSION, entries: [] };
}

function sanitizeEntry(raw: unknown): CatalogCacheEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const text = typeof raw.text === "string" ? raw.text : "";
  const fetchedAt = typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : 0;
  if (!url || !text || fetchedAt <= 0) return undefined;
  return { url, text, fetchedAt, bytes: Buffer.byteLength(text, "utf-8") };
}

/** Read the cache file; missing, unreadable or corrupt files read as empty. */
export function readCatalogCache(): CatalogCache {
  try {
    const raw = fs.readFileSync(catalogCachePath(), "utf-8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return emptyCache();
    const entries: CatalogCacheEntry[] = [];
    const seen = new Set<string>();
    for (const candidate of parsed.entries) {
      const entry = sanitizeEntry(candidate);
      if (!entry || seen.has(entry.url)) continue;
      seen.add(entry.url);
      entries.push(entry);
    }
    // Newest first, so eviction and any consumer see a stable order.
    entries.sort((left, right) => right.fetchedAt - left.fetchedAt);
    return { version: CATALOG_CACHE_VERSION, entries };
  } catch {
    return emptyCache();
  }
}

function serializeCache(entries: CatalogCacheEntry[]): string {
  return `${JSON.stringify({ version: CATALOG_CACHE_VERSION, entries }, null, 2)}\n`;
}

function writeFileAtomically(target: string, contents: string): boolean {
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    ensureGlobalConfigDir();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temp, contents, "utf-8");
    try {
      fs.renameSync(temp, target);
    } catch {
      // Windows may refuse the rename while another handle is open; a copy is
      // still atomic enough for a cache (next write repairs a torn file).
      fs.copyFileSync(temp, target);
      fs.rmSync(temp, { force: true });
    }
    return true;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // The temp path is disposable; nothing to do if it already vanished.
    }
    return false;
  }
}

function pruneCache(entries: CatalogCacheEntry[]): CatalogCacheEntry[] {
  const kept = [...entries].sort((left, right) => right.fetchedAt - left.fetchedAt).slice(0, MAX_CACHED_CATALOG_SOURCES);
  // Drop oldest entries until the serialized file fits the byte cap. The file
  // also carries formatting overhead, so measure the real serialization.
  while (kept.length > 0 && Buffer.byteLength(serializeCache(kept), "utf-8") > MAX_CATALOG_CACHE_BYTES) {
    kept.pop();
  }
  return kept;
}

/**
 * Store one remote index. Returns false (and leaves the cache untouched) when
 * the URL is not cacheable, the text exceeds the cache cap or the write fails.
 */
export function writeCatalogCache(url: string, text: string): boolean {
  const key = typeof url === "string" ? url.trim() : "";
  if (!isCacheableCatalogSource(key)) return false;
  if (typeof text !== "string" || text === "") return false;
  if (Buffer.byteLength(text, "utf-8") > MAX_CATALOG_CACHE_BYTES) return false;
  const existing = readCatalogCache().entries.filter((entry) => entry.url !== key);
  const entry: CatalogCacheEntry = {
    url: key,
    text,
    fetchedAt: Date.now(),
    bytes: Buffer.byteLength(text, "utf-8"),
  };
  const entries = pruneCache([entry, ...existing]);
  if (!entries.some((candidate) => candidate.url === key && candidate.fetchedAt === entry.fetchedAt)) return false;
  return writeFileAtomically(catalogCachePath(), serializeCache(entries));
}

/**
 * Read one cached index. `fresh` is true only while `ageMs <= maxAgeMs`; a stale
 * entry is still returned so a failed fetch can fall back to it.
 */
export function getCached(url: string, maxAgeMs: number = DEFAULT_CATALOG_CACHE_TTL_MS): CachedCatalogText | undefined {
  const key = typeof url === "string" ? url.trim() : "";
  if (!key) return undefined;
  const entry = readCatalogCache().entries.find((candidate) => candidate.url === key);
  if (!entry) return undefined;
  const ttl = typeof maxAgeMs === "number" && Number.isFinite(maxAgeMs) ? maxAgeMs : DEFAULT_CATALOG_CACHE_TTL_MS;
  const ageMs = Math.max(0, Date.now() - entry.fetchedAt);
  return {
    url: entry.url,
    text: entry.text,
    fetchedAt: entry.fetchedAt,
    ageMs,
    fresh: ageMs <= ttl,
  };
}

/** Drop one cached URL, or every cached URL. Returns how many entries were removed. */
export function invalidateCatalogCache(url?: string): number {
  const cache = readCatalogCache();
  if (cache.entries.length === 0) return 0;
  if (url === undefined) {
    const removed = cache.entries.length;
    try {
      fs.rmSync(catalogCachePath(), { force: true });
    } catch {
      // A cache that cannot be deleted still reads as empty on the next write.
      try {
        writeFileAtomically(catalogCachePath(), serializeCache([]));
      } catch {
        // Nothing else to try: a stale file is only a performance detail.
      }
    }
    return removed;
  }
  const key = url.trim();
  const remaining = cache.entries.filter((entry) => entry.url !== key);
  const removed = cache.entries.length - remaining.length;
  if (removed === 0) return 0;
  if (remaining.length === 0) {
    try {
      fs.rmSync(catalogCachePath(), { force: true });
    } catch {
      // Ignored: the next read/write repairs the file.
    }
    return removed;
  }
  writeFileAtomically(catalogCachePath(), serializeCache(remaining));
  return removed;
}

/** One-line age description for warnings/CLI output. */
export function describeCacheAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 60) return `${seconds}s old`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes}m old`;
  const hours = Math.round(minutes / 60);
  return `${hours}h old`;
}
