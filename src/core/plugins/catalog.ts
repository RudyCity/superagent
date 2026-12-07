/**
 * Static plugin catalog (P4a, no marketplace).
 *
 * A catalog is a plain JSON index (local file or read-only HTTPS URL) that maps
 * plugin ids to a source and an integrity pin. SuperAgent never publishes,
 * curates or hosts anything: an operator points it at an index they trust, and
 * install/update materialize one listed entry.
 *
 * Hardening (still read-only, still no marketplace):
 * - An index may be signed with ed25519 (`catalogSignature.ts`). Trusted keys and
 *   the `if-signed`/`require`/`off` policy live under `plugins.catalog` in
 *   `model-config.json`; a refused source contributes no entries and exactly one
 *   structured issue.
 * - Remote http(s) indexes are cached under the config root
 *   (`catalogCache.ts`): a fresh entry is served without a fetch (60 min TTL), a
 *   stale one is used with a warning only when the fetch fails, and local files
 *   are always read fresh.
 * - `loadCatalogs()` reports a per-source breakdown (`sources[]`) next to the
 *   merged, later-source-wins entry list.
 */

import fs from "fs";
import path from "path";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import type { ManifestIssue } from "./manifest.js";
import {
  DEFAULT_CATALOG_CACHE_TTL_MS,
  describeCacheAge,
  getCached,
  isCacheableCatalogSource,
  writeCatalogCache,
} from "./catalogCache.js";
import {
  catalogSignatureStatus,
  evaluateCatalogSignature,
  type CatalogSignatureStatus,
} from "./catalogSignature.js";

export const CATALOG_SCHEMA = "superagent.plugins.index/1";
const MAX_INDEX_BYTES = 1024 * 1024;
const INDEX_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

export type CatalogSource =
  | { kind: "dir"; path: string }
  | { kind: "tarball"; url: string; sha256: string }
  | { kind: "git"; url: string; ref: string };

export interface CatalogEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  tags: string[];
  source: CatalogSource;
  minEngine?: string;
}

export interface CatalogIndex {
  schema: string;
  source: string;
  plugins: CatalogEntry[];
}

/** One configured source as it was actually loaded. */
export interface CatalogSourceLoad {
  source: string;
  entries: CatalogEntry[];
  issues: ManifestIssue[];
  signature?: CatalogSignatureStatus;
  /** True when the index text came from the local cache (remote sources only). */
  cached: boolean;
}

export interface CatalogLoadResult {
  /** Merged entries; later sources win on duplicate ids. */
  entries: CatalogEntry[];
  issues: ManifestIssue[];
  sources: CatalogSourceLoad[];
}

export interface CatalogLoadOptions {
  /** Force a remote refetch even when a fresh cache entry exists. */
  refresh?: boolean;
  /** Override the remote cache TTL in milliseconds (tests/tooling). */
  cacheTtlMs?: number;
}

export interface LoadCatalogsOptions {
  /**
   * Force a refetch. `true` refreshes every source; a string refreshes only the
   * matching configured source (`/plugin catalog refresh <source>`).
   */
  refresh?: boolean | string;
  /** Override the remote cache TTL in milliseconds (tests/tooling). */
  cacheTtlMs?: number;
}

export interface CatalogSourceResult {
  ok: boolean;
  source?: string;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Configured index sources; a fresh profile defaults to the workspace index. */
export function getCatalogSources(): string[] {
  try {
    const config = loadModelConfig() as any;
    const configured = config?.plugins?.catalog?.sources;
    if (Array.isArray(configured)) {
      const sources = configured.filter((entry: unknown): entry is string => typeof entry === "string" && entry.trim() !== "");
      if (sources.length > 0) return sources;
    }
  } catch {
    // A broken config must not hide the workspace default.
  }
  return [path.join("plugins", "index.json")];
}

export function addCatalogSource(source: string): CatalogSourceResult {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, error: "catalog source must not be empty" };
  if (!/^(https?:\/\/|[A-Za-z]:[\\/]|\.{0,2}[\\/])/i.test(trimmed) && !/^[\w.-]+[\\/]/.test(trimmed) && !fs.existsSync(trimmed)) {
    return { ok: false, error: `catalog source "${trimmed}" is not a URL or existing path` };
  }
  // Seed from the effective list so adding one source keeps the workspace
  // default instead of silently replacing it.
  const effective = getCatalogSources();
  let added = false;
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.catalog) config.plugins.catalog = {};
    const sources: string[] = Array.isArray(config.plugins.catalog.sources)
      ? config.plugins.catalog.sources
      : [...effective];
    if (sources.includes(trimmed)) {
      config.plugins.catalog.sources = sources;
      return;
    }
    sources.push(trimmed);
    config.plugins.catalog.sources = sources;
    added = true;
  });
  return added ? { ok: true, source: trimmed } : { ok: false, error: `catalog source already configured: ${trimmed}` };
}

export function removeCatalogSource(source: string): boolean {
  const trimmed = source.trim();
  let removed = false;
  mutateModelConfig((config: any) => {
    const sources = config?.plugins?.catalog?.sources;
    if (!Array.isArray(sources)) return;
    const index = sources.indexOf(trimmed);
    if (index < 0) return;
    sources.splice(index, 1);
    removed = true;
    if (sources.length === 0) delete config.plugins.catalog;
  });
  return removed;
}

function validateSource(raw: unknown, issues: ManifestIssue[], entryId: string): CatalogSource | null {
  if (!isRecord(raw)) {
    issues.push({ severity: "error", code: "catalog_source_missing", message: `catalog entry "${entryId}" has no source` });
    return null;
  }
  const kind = asString(raw.kind);
  if (kind === "dir") {
    const dirPath = asString(raw.path).trim();
    if (!dirPath) {
      issues.push({ severity: "error", code: "catalog_source_invalid", message: `catalog entry "${entryId}" dir source has no path` });
      return null;
    }
    return { kind: "dir", path: dirPath };
  }
  if (kind === "tarball") {
    const url = asString(raw.url).trim();
    const sha256 = asString(raw.sha256).trim().toLowerCase();
    if (!/^https?:\/\//i.test(url)) {
      issues.push({ severity: "error", code: "catalog_source_invalid", message: `catalog entry "${entryId}" tarball source must be an http(s) URL` });
      return null;
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      issues.push({ severity: "error", code: "catalog_source_invalid", message: `catalog entry "${entryId}" tarball source needs a sha256 digest` });
      return null;
    }
    return { kind: "tarball", url, sha256 };
  }
  if (kind === "git") {
    const url = asString(raw.url).trim();
    const ref = asString(raw.ref).trim();
    if (!/^(https?:\/\/|file:\/\/)/i.test(url) || !ref) {
      issues.push({ severity: "error", code: "catalog_source_invalid", message: `catalog entry "${entryId}" git source needs an http(s)/file URL and a pinned ref` });
      return null;
    }
    return { kind: "git", url, ref };
  }
  issues.push({ severity: "error", code: "catalog_source_invalid", message: `catalog entry "${entryId}" has unknown source kind "${kind || "(none)"}"` });
  return null;
}

/** Parse and validate one index document. */
export function parseCatalogIndex(raw: unknown, label: string): { index?: CatalogIndex; issues: ManifestIssue[] } {
  const issues: ManifestIssue[] = [];
  if (!isRecord(raw)) {
    return { issues: [{ severity: "error", code: "catalog_not_object", message: `${label}: catalog must be a JSON object` }] };
  }
  if (raw.schema !== CATALOG_SCHEMA) {
    issues.push({
      severity: "error",
      code: "catalog_schema_invalid",
      message: `${label}: expected schema "${CATALOG_SCHEMA}", found "${asString(raw.schema) || "(none)"}"`,
    });
  }
  const rawPlugins = Array.isArray(raw.plugins) ? raw.plugins : [];
  const plugins: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of rawPlugins) {
    if (!isRecord(candidate)) {
      issues.push({ severity: "error", code: "catalog_entry_invalid", message: `${label}: plugin entries must be objects` });
      continue;
    }
    const id = asString(candidate.id).trim();
    if (!ID_PATTERN.test(id)) {
      issues.push({ severity: "error", code: "catalog_id_invalid", message: `${label}: plugin id "${id}" must be a lowercase slug (2-49 chars)` });
      continue;
    }
    if (seen.has(id)) {
      issues.push({ severity: "error", code: "catalog_id_duplicate", message: `${label}: plugin id "${id}" is listed twice` });
      continue;
    }
    seen.add(id);
    const source = validateSource(candidate.source, issues, id);
    if (!source) continue;
    plugins.push({
      id,
      name: asString(candidate.name, id).trim(),
      version: asString(candidate.version, "0.0.0").trim(),
      description: asString(candidate.description).trim(),
      tags: asStringArray(candidate.tags),
      source,
      minEngine: asString(candidate.minEngine).trim() || undefined,
    });
  }
  return { index: { schema: CATALOG_SCHEMA, source: label, plugins }, issues };
}

interface IndexTextResult {
  text: string;
  cached: boolean;
  issues: ManifestIssue[];
}

/** Fetch one remote index under the existing timeout/byte bounds. */
async function fetchIndexText(source: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INDEX_TIMEOUT_MS);
  try {
    const response = await fetch(source, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_INDEX_BYTES) throw new Error(`index exceeds ${MAX_INDEX_BYTES} bytes`);
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_INDEX_BYTES) throw new Error(`index exceeds ${MAX_INDEX_BYTES} bytes`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function readLocalIndexText(source: string): string {
  const resolved = path.resolve(source);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error("not a file");
  if (stat.size > MAX_INDEX_BYTES) throw new Error(`index exceeds ${MAX_INDEX_BYTES} bytes`);
  return fs.readFileSync(resolved, "utf-8");
}

function resolveCacheTtl(cacheTtlMs: number | undefined): number {
  return typeof cacheTtlMs === "number" && Number.isFinite(cacheTtlMs) ? cacheTtlMs : DEFAULT_CATALOG_CACHE_TTL_MS;
}

/**
 * Read one index's text.
 *
 * Remote (http/https) sources consult the cache first; a fresh entry is served
 * without a fetch and a stale entry is used only when the fetch fails (with a
 * warning). Local files are always read fresh and never cached.
 */
async function readIndexText(
  source: string,
  options: { refresh: boolean; cacheTtlMs: number },
): Promise<IndexTextResult> {
  if (!isCacheableCatalogSource(source)) {
    return { text: readLocalIndexText(source), cached: false, issues: [] };
  }
  if (!options.refresh) {
    const fresh = getCached(source, options.cacheTtlMs);
    if (fresh?.fresh) return { text: fresh.text, cached: true, issues: [] };
  }
  try {
    const text = await fetchIndexText(source);
    writeCatalogCache(source, text);
    return { text, cached: false, issues: [] };
  } catch (error: any) {
    // An offline/hiccuping host may fall back to whatever was cached earlier.
    const stale = getCached(source);
    if (stale) {
      return {
        text: stale.text,
        cached: true,
        issues: [
          {
            severity: "warning",
            code: "catalog_cache_stale",
            message:
              `${source}: fetch failed (${error?.message || String(error)}); serving the cached index from ` +
              `${describeCacheAge(stale.ageMs)}. Run /plugin catalog refresh "${source}" to retry.`,
          },
        ],
      };
    }
    throw error;
  }
}

/**
 * Load one catalog source (local path or read-only HTTPS URL).
 *
 * The signature policy is enforced here: a refused source yields no index (so no
 * entries) and exactly one structured signature issue. `signature` and `cached`
 * are reported for `/plugin catalog` and `/plugin catalog verify`.
 */
export async function loadCatalog(
  source: string,
  options: CatalogLoadOptions = {},
): Promise<{ index?: CatalogIndex; issues: ManifestIssue[]; signature?: CatalogSignatureStatus; cached?: boolean }> {
  let read: IndexTextResult;
  try {
    read = await readIndexText(source, {
      refresh: options.refresh === true,
      cacheTtlMs: resolveCacheTtl(options.cacheTtlMs),
    });
  } catch (error: any) {
    return {
      issues: [
        {
          severity: "error",
          code: "catalog_unreadable",
          message: `${source}: ${error?.message || String(error)}`,
        },
      ],
    };
  }

  const issues: ManifestIssue[] = [...read.issues];
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch (error: any) {
    issues.push({ severity: "error", code: "catalog_json_invalid", message: `${source}: ${error?.message || String(error)}` });
    return { issues, cached: read.cached };
  }

  const signature = catalogSignatureStatus(read.text, raw);
  const decision = evaluateCatalogSignature(signature);
  if (!decision.accepted) {
    issues.push({
      severity: "error",
      code: decision.code || "catalog_signature_invalid",
      message: `${source}: catalog signature refused (${decision.reason}); no entries were loaded from this source`,
    });
    return { issues, signature, cached: read.cached };
  }

  const parsed = parseCatalogIndex(raw, source);
  issues.push(...parsed.issues);
  return { index: parsed.index, issues, signature, cached: read.cached };
}

/**
 * Load every configured source and report both the merged entries (later
 * sources win on id conflicts) and a per-source breakdown.
 *
 * `refresh` forces a remote refetch: `true` for every source, or one source
 * string for `/plugin catalog refresh <source>`.
 */
export async function loadCatalogs(options: LoadCatalogsOptions = {}): Promise<CatalogLoadResult> {
  const sources = getCatalogSources();
  const issues: ManifestIssue[] = [];
  const byId = new Map<string, CatalogEntry>();
  const breakdown: CatalogSourceLoad[] = [];
  const refreshAll = options.refresh === true;
  const refreshSource = typeof options.refresh === "string" ? options.refresh.trim() : "";
  for (const source of sources) {
    const refresh = refreshAll || (refreshSource !== "" && refreshSource === source);
    const result = await loadCatalog(source, { refresh, cacheTtlMs: options.cacheTtlMs });
    const entries = result.index?.plugins || [];
    issues.push(...result.issues);
    for (const entry of entries) {
      const existing = byId.get(entry.id);
      if (existing) {
        issues.push({
          severity: "warning",
          code: "catalog_duplicate_entry",
          message: `catalog entry "${entry.id}" from ${source} overrides ${existing.source.kind} entry from an earlier source`,
        });
      }
      byId.set(entry.id, entry);
    }
    breakdown.push({
      source,
      entries,
      issues: result.issues,
      signature: result.signature,
      cached: result.cached === true,
    });
  }
  return { entries: [...byId.values()], issues, sources: breakdown };
}

export function searchCatalog(entries: CatalogEntry[], query: string): CatalogEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => {
    const haystack = [entry.id, entry.name, entry.description, ...entry.tags].join(" ").toLowerCase();
    return haystack.includes(needle);
  });
}

export function findCatalogEntry(entries: CatalogEntry[], id: string): CatalogEntry | undefined {
  const needle = id.trim().toLowerCase();
  return entries.find((entry) => entry.id === needle || entry.name.toLowerCase() === needle);
}

/** One-line human summary used by search/list output. */
export function catalogEntrySummary(entry: CatalogEntry, installedVersion?: string): string {
  const source = entry.source.kind === "dir"
    ? `dir:${entry.source.path}`
    : entry.source.kind === "tarball"
      ? `tarball:${entry.source.url}`
      : `git:${entry.source.url}#${entry.source.ref}`;
  const state = installedVersion
    ? installedVersion === entry.version
      ? "installed"
      : `update ${installedVersion} -> ${entry.version}`
    : "not installed";
  return `${entry.id}@${entry.version} — ${entry.description || "(no description)"} [${source}] (${state})`;
}
