/**
 * subagentTranscriptFile.ts — Persist a subagent transcript to disk so it can be
 * read after the CLI process that owned it is gone.
 *
 * Written next to the existing JSON reports (`~/.superagent-r/subagents/`), one
 * `<id>.log` per worker. The first line is a `#meta {json}` header carrying the
 * worker identity, so a transcript row can show real type/role/status instead of
 * a generic "from disk". Files written before this header existed still parse:
 * they simply have no metadata.
 */

import fs from "fs";
import path from "path";
import { getRootConfigDir } from "../core/config/paths.js";
import { buildSubagentTranscript } from "./subagentTranscript.js";

const META_PREFIX = "#meta ";
const META_VERSION = 1;
const DEFAULT_MAX_AGE_DAYS = 7;
const DEFAULT_MAX_FILES = 100;
/** The `#meta` header is one short JSON line; never decode the whole transcript for it. */
const META_HEADER_READ_BYTES = 8192;

/**
 * Header metadata keyed by transcript path, validated against the file's
 * mtime+size. The subagent board polls this list every few seconds, and a
 * worker transcript only changes while that worker is writing, so unchanged
 * files must not be re-read (or re-decoded) on every poll.
 */
const headerMetaCache = new Map<string, { mtimeMs: number; size: number; meta?: TranscriptMeta }>();

export interface TranscriptMeta {
  version: number;
  id: string;
  typeName?: string;
  role?: string;
  status?: string;
  at?: number;
  /** Chat session that spawned the worker; older transcripts have no value and stay hidden from session lists. */
  sessionId?: string;
}

export interface PersistedTranscript {
  id: string;
  mtimeMs: number;
  meta?: TranscriptMeta;
}

export interface PruneOptions {
  maxAgeDays?: number;
  maxFiles?: number;
  now?: number;
}

export function subagentTranscriptDir(): string {
  // getRootConfigDir honors SUPERAGENT_CONFIG_DIR and the test worker profile, so
  // this resolves to ~/.superagent-r/subagents in production and to a throwaway
  // temp directory under vitest.
  return path.join(getRootConfigDir(), "subagents");
}

export function subagentTranscriptPath(subagentId: string): string {
  return path.join(subagentTranscriptDir(), `${subagentId}.log`);
}

export function serializeTranscriptMeta(inst: any): string {
  const meta: TranscriptMeta = {
    version: META_VERSION,
    id: String(inst?.id ?? "unknown"),
    typeName: typeof inst?.typeName === "string" ? inst.typeName : undefined,
    role: typeof inst?.role === "string" ? inst.role : undefined,
    status: typeof inst?.status === "string" ? inst.status : undefined,
    at: Date.now(),
    sessionId: resolveInstanceSessionId(inst),
  };
  return `${META_PREFIX}${JSON.stringify(meta)}`;
}

/** Session id of the worker that owns the transcript, or undefined when unknown. */
function resolveInstanceSessionId(inst: any): string | undefined {
  const captured = typeof inst?.parentSessionId === "string" ? inst.parentSessionId.trim() : "";
  if (captured) return captured;
  try {
    const fromParent =
      typeof inst?.parentAgent?.sessionId === "string" ? inst.parentAgent.sessionId.trim() : "";
    if (fromParent) return fromParent;
    if (typeof inst?.parentAgent?.getSessionId === "function") {
      const resolved = inst.parentAgent.getSessionId();
      if (typeof resolved === "string" && resolved.trim()) return resolved.trim();
    }
  } catch {
    /* best-effort identity only */
  }
  return undefined;
}

export function parseTranscriptMeta(line: string | undefined): TranscriptMeta | undefined {
  if (typeof line !== "string" || !line.startsWith(META_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(META_PREFIX.length)) as TranscriptMeta;
    if (!parsed || typeof parsed.id !== "string") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Write (or overwrite) the transcript for one instance. Returns the file path,
 * or undefined when the instance is unusable or the write fails — persistence is
 * best-effort and must never fail a subagent run.
 */
export function persistSubagentTranscript(inst: any): string | undefined {
  const id = inst?.id;
  if (!id) return undefined;
  try {
    fs.mkdirSync(subagentTranscriptDir(), { recursive: true });
    const file = subagentTranscriptPath(String(id));
    const body = buildSubagentTranscript(inst).join("\n");
    fs.writeFileSync(file, `${serializeTranscriptMeta(inst)}\n${body}\n`, "utf-8");
    prunePersistedSubagentTranscripts();
    return file;
  } catch {
    return undefined;
  }
}

export function subagentTranscriptExists(subagentId: string): boolean {
  try {
    return fs.existsSync(subagentTranscriptPath(subagentId));
  } catch {
    return false;
  }
}

function readTranscriptLines(subagentId: string): string[] | undefined {
  try {
    const raw = fs.readFileSync(subagentTranscriptPath(subagentId), "utf-8");
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  } catch {
    return undefined;
  }
}

/** Read a persisted transcript without its metadata header. */
export function readPersistedSubagentTranscript(subagentId: string): string[] | undefined {
  const lines = readTranscriptLines(subagentId);
  if (!lines) return undefined;
  return parseTranscriptMeta(lines[0]) ? lines.slice(1) : lines;
}

export function readPersistedTranscriptMeta(subagentId: string): TranscriptMeta | undefined {
  const lines = readTranscriptLines(subagentId);
  return lines ? parseTranscriptMeta(lines[0]) : undefined;
}

/**
 * List transcripts on disk, newest first. Used to keep finished workers visible
 * in the subagent list after the CLI process that owned them exited. Pass a
 * `sessionId` to keep only transcripts written by that chat session; legacy
 * transcripts without a session id never match.
 */
export function listPersistedSubagentTranscripts(limit = 50, sessionId?: string): PersistedTranscript[] {
  try {
    const dir = subagentTranscriptDir();
    if (!fs.existsSync(dir)) return [];
    const entries: PersistedTranscript[] = [];
    const seen = new Set<string>();
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const id = name.slice(0, -4);
      if (!id) continue;
      try {
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        seen.add(file);
        const meta = readHeaderMeta(file, stat.mtimeMs, stat.size);
        if (sessionId !== undefined && meta?.sessionId !== sessionId) continue;
        entries.push({ id, mtimeMs: stat.mtimeMs, meta });
      } catch {
        /* skip unreadable entry */
      }
    }
    for (const cachedFile of headerMetaCache.keys()) {
      if (!seen.has(cachedFile)) headerMetaCache.delete(cachedFile);
    }
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}

/**
 * Parse the `#meta` header by reading only the file's first bytes. Reading the
 * full transcript here costs milliseconds per worker on every poll while the
 * header itself is a couple hundred bytes.
 */
function readHeaderMeta(file: string, mtimeMs: number, size: number): TranscriptMeta | undefined {
  const cached = headerMetaCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.meta;

  let meta: TranscriptMeta | undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const wanted = Math.min(META_HEADER_READ_BYTES, Math.max(size, 1));
    const buffer = Buffer.allocUnsafe(wanted);
    const bytesRead = fs.readSync(fd, buffer, 0, wanted, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf-8");
    const newline = head.indexOf("\n");
    meta = parseTranscriptMeta(newline === -1 ? head : head.slice(0, newline));
  } catch {
    /* unreadable file: treat as header-less, never fail the listing */
    meta = undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  headerMetaCache.set(file, { mtimeMs, size, meta });
  return meta;
}

/**
 * Delete transcript logs that are older than `maxAgeDays`, or beyond the newest
 * `maxFiles`. JSON reports are never touched. Returns how many files were
 * removed. Best-effort: a failure to prune must not fail a subagent run.
 */
export function prunePersistedSubagentTranscripts(opts: PruneOptions = {}): number {
  const maxAgeDays = opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const now = opts.now ?? Date.now();
  try {
    const dir = subagentTranscriptDir();
    if (!fs.existsSync(dir)) return 0;
    const entries: Array<{ file: string; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const file = path.join(dir, name);
      try {
        entries.push({ file, mtimeMs: fs.statSync(file).mtimeMs });
      } catch {
        /* skip */
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const maxAgeMs = Math.max(0, maxAgeDays) * 24 * 60 * 60 * 1000;
    let removed = 0;
    entries.forEach((entry, index) => {
      const tooOld = maxAgeMs > 0 && now - entry.mtimeMs > maxAgeMs;
      const tooMany = index >= Math.max(1, maxFiles);
      if (!tooOld && !tooMany) return;
      try {
        fs.unlinkSync(entry.file);
        removed++;
      } catch {
        /* keep going */
      }
    });
    return removed;
  } catch {
    return 0;
  }
}
