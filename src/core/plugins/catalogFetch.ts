/**
 * Catalog source materialization (P4a).
 *
 * A catalog entry says where a plugin comes from; this module turns that
 * reference into an ordinary directory that `installPlugin` can validate,
 * digest and copy. It never installs, enables or executes plugin code.
 *
 * Guarantees:
 * - `dir` sources are only resolved; nothing is copied or deleted.
 * - `tarball` downloads are bounded (timeout + byte cap) and the sha256 is
 *   verified over the received bytes before anything is unpacked.
 * - `git` checkouts are pinned: the advertised ref is checked out and, when it
 *   looks like a commit, HEAD must start with it.
 * - tarball/git work trees live under a disposable temp root; the caller owns
 *   them through the returned `cleanup` callback.
 * - tar/git are required tools for their respective kinds; when they are
 *   missing the result fails closed with a clear error instead of guessing.
 *
 * Untrusted strings are never interpolated into a shell: tar/git run through
 * argv arrays only.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import type { CatalogEntry, CatalogSource } from "./catalog.js";

export interface CatalogFetchOptions {
  /** Parent directory for disposable work trees; defaults to `os.tmpdir()`. */
  tmpRoot?: string;
  /** Network, clone and extraction timeout in milliseconds; defaults to 20s. */
  timeoutMs?: number;
  /** Hard cap on a downloaded tarball in bytes; defaults to 10 MiB. */
  maxBytes?: number;
}

export type CatalogFetchResult =
  | { ok: true; dir: string; cleanup: () => void }
  | { ok: false; error: string };

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const MANIFEST_FILENAME = "plugin.json";
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/** Best-effort, idempotent removal of a disposable tree. */
function removeTree(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  } catch {
    // The temp tree is disposable; a Windows lock must not hide the real result.
  }
}

interface FetchLimits {
  tmpRoot: string;
  timeoutMs: number;
  maxBytes: number;
}

function resolveLimits(options: CatalogFetchOptions): FetchLimits {
  const requestedTmpRoot = typeof options.tmpRoot === "string" ? options.tmpRoot.trim() : "";
  const requestedTimeout = options.timeoutMs;
  const requestedMaxBytes = options.maxBytes;
  return {
    tmpRoot: path.resolve(requestedTmpRoot || os.tmpdir()),
    timeoutMs: typeof requestedTimeout === "number" && Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : DEFAULT_TIMEOUT_MS,
    maxBytes: typeof requestedMaxBytes === "number" && Number.isFinite(requestedMaxBytes) && requestedMaxBytes > 0
      ? Math.floor(requestedMaxBytes)
      : DEFAULT_MAX_BYTES,
  };
}

function createTempDir(tmpRoot: string): string {
  fs.mkdirSync(tmpRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tmpRoot, "superagent-catalog-"));
}

function isPluginRoot(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, MANIFEST_FILENAME)).isFile();
  } catch {
    return false;
  }
}

/**
 * A plugin root contains `plugin.json`, either directly or one level down
 * (tarballs are commonly packed with a single top-level folder).
 */
function locatePluginRoot(dir: string): string | null {
  const root = path.resolve(dir);
  if (isPluginRoot(root)) return root;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map((entry) => path.join(root, entry.name))
    .filter(isPluginRoot)
    .sort();
  if (candidates.length > 1) {
    throw new Error(`found ${candidates.length} plugin roots; a catalog source must contain exactly one ${MANIFEST_FILENAME}`);
  }
  return candidates[0] ?? null;
}

function materializeDirSource(source: Extract<CatalogSource, { kind: "dir" }>, label: string): CatalogFetchResult {
  const resolved = path.resolve(source.path);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return fail(`${label}: dir source "${resolved}" does not exist`);
  }
  if (!stat.isDirectory()) return fail(`${label}: dir source "${resolved}" is not a folder`);
  let root: string | null;
  try {
    root = locatePluginRoot(resolved);
  } catch (error) {
    return fail(`${label}: ${errorMessage(error)}`);
  }
  if (!root) {
    return fail(`${label}: dir source "${resolved}" has no ${MANIFEST_FILENAME} (checked the folder and one level of nesting)`);
  }
  return { ok: true, dir: root, cleanup: () => undefined };
}

interface ToolRun {
  ok: boolean;
  stdout: string;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
  detail: string;
}

/**
 * A missing executable surfaces as ENOENT with node's spawn, but Bun/Windows
 * may route through cmd.exe and report "not recognized" with exit code 1.
 * Treat both as "tool unavailable" so the caller still fails closed clearly.
 */
const MISSING_TOOL_MESSAGE = /is not recognized as an internal or external command|is not recognized as the name of a cmdlet|command not found/i;

interface ToolRunOptions {
  cwd?: string;
  timeoutMs: number;
  env?: Record<string, string>;
}

/**
 * Run a system tool with an argv array (never a shell string) and normalize
 * execa's success/error shapes into one inspectable result.
 */
async function runTool(command: string, args: string[], options: ToolRunOptions): Promise<ToolRun> {
  // execa types differ between the success and error shapes; the runtime fields
  // checked below (`code`, `timedOut`, `failed`) exist on both.
  const raw: any = await execa(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs,
    reject: false,
    windowsHide: true,
  });
  const stderr = typeof raw?.stderr === "string" ? raw.stderr.trim() : "";
  return {
    ok: raw?.failed !== true,
    stdout: typeof raw?.stdout === "string" ? raw.stdout : "",
    stderr,
    missing: raw?.code === "ENOENT" || raw?.cause?.code === "ENOENT" || MISSING_TOOL_MESSAGE.test(stderr),
    timedOut: raw?.timedOut === true,
    detail: stderr
      || (typeof raw?.shortMessage === "string" ? raw.shortMessage : "")
      || (typeof raw?.message === "string" ? raw.message : ""),
  };
}

function describeToolFailure(tool: string, run: ToolRun): string {
  if (run.missing) return `${tool} is required to materialize this catalog source but was not found on PATH`;
  if (run.timedOut) return `${tool} timed out`;
  return `${tool} failed${run.detail ? `: ${run.detail}` : ""}`;
}

/** Release an unread response body so a rejected download cannot hold a socket. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be closed or locked; rejecting it is best effort.
  }
}

/** Download a tarball with an abort timeout and an incremental byte cap. */
async function downloadTarball(url: string, timeoutMs: number, maxBytes: number): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`timed out after ${timeoutMs}ms`);
      throw new Error(errorMessage(error));
    }
    if (!response.ok) {
      await discardBody(response);
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardBody(response);
      throw new Error(`download exceeds the ${maxBytes}-byte limit (content-length ${declared})`);
    }
    const body = response.body;
    if (!body) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxBytes) throw new Error(`download exceeds the ${maxBytes}-byte limit`);
      return bytes;
    }
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`download exceeds the ${maxBytes}-byte limit`);
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`timed out after ${timeoutMs}ms`);
      throw error instanceof Error ? error : new Error(String(error));
    }
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
  }
}

async function materializeTarballSource(
  source: Extract<CatalogSource, { kind: "tarball" }>,
  tempDir: string,
  limits: FetchLimits,
  label: string,
): Promise<CatalogFetchResult> {
  if (!/^https?:\/\//i.test(source.url)) {
    return fail(`${label}: tarball source must be an http(s) URL`);
  }
  if (!SHA256_PATTERN.test(source.sha256)) {
    return fail(`${label}: tarball source needs a 64-character sha256 digest`);
  }

  let bytes: Buffer;
  try {
    bytes = await downloadTarball(source.url, limits.timeoutMs, limits.maxBytes);
  } catch (error) {
    return fail(`${label}: failed to download ${source.url}: ${errorMessage(error)}`);
  }

  const expected = source.sha256.toLowerCase();
  const actual = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    return fail(`${label}: ${source.url} failed sha256 verification (expected ${expected}, received ${actual}); nothing was unpacked`);
  }

  const archivePath = path.join(tempDir, "plugin.tgz");
  const extractDir = path.join(tempDir, "unpacked");
  fs.writeFileSync(archivePath, bytes);
  fs.mkdirSync(extractDir, { recursive: true });

  // GNU tar parses `C:\...` as a remote `host:path` spec, so an absolute Windows
  // path fails with "Cannot connect to C: resolve failed". Both the archive and
  // the target live directly inside `tempDir`, so relative names are portable
  // across GNU tar, bsdtar and the Windows System32 tar.
  const tarRun = await runTool("tar", ["-xzf", path.basename(archivePath), "-C", path.basename(extractDir)], {
    cwd: tempDir,
    timeoutMs: limits.timeoutMs,
  });
  if (!tarRun.ok) return fail(`${label}: ${describeToolFailure("tar", tarRun)}`);

  const root = locatePluginRoot(extractDir);
  if (!root) {
    return fail(`${label}: tarball ${source.url} does not contain a ${MANIFEST_FILENAME} at its root or one level down`);
  }
  return { ok: true, dir: root, cleanup: () => removeTree(tempDir) };
}

async function materializeGitSource(
  source: Extract<CatalogSource, { kind: "git" }>,
  tempDir: string,
  limits: FetchLimits,
  label: string,
): Promise<CatalogFetchResult> {
  if (!/^(https?:\/\/|file:\/\/)/i.test(source.url)) {
    return fail(`${label}: git source must be an http(s) or file URL`);
  }
  const ref = source.ref.trim();
  if (!ref) return fail(`${label}: git source needs a pinned ref`);
  // argv arrays already prevent shell injection; refuse leading dashes and
  // whitespace so the ref cannot be reinterpreted as a git option.
  if (ref.startsWith("-") || /[\s\u0000-\u001f]/.test(ref)) {
    return fail(`${label}: git ref "${ref}" is not a usable ref name`);
  }

  const cloneDir = path.join(tempDir, "repo");
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };

  const shallow = await runTool("git", ["clone", "--depth", "1", "--branch", ref, source.url, cloneDir], {
    timeoutMs: limits.timeoutMs,
    env: gitEnv,
  });
  if (!shallow.ok) {
    if (shallow.missing) return fail(`${label}: ${describeToolFailure("git", shallow)}`);
    if (shallow.timedOut) return fail(`${label}: ${describeToolFailure("git", shallow)}`);
    // A commit sha (or refs the shallow clone cannot resolve) needs a full clone.
    removeTree(cloneDir);
    const full = await runTool("git", ["clone", "--", source.url, cloneDir], {
      timeoutMs: limits.timeoutMs,
      env: gitEnv,
    });
    if (!full.ok) return fail(`${label}: ${describeToolFailure("git", full)}`);
    const checkout = await runTool("git", ["checkout", "--detach", ref], {
      cwd: cloneDir,
      timeoutMs: limits.timeoutMs,
      env: gitEnv,
    });
    if (!checkout.ok) {
      return fail(`${label}: git ref "${ref}" is not available in ${source.url}${checkout.detail ? ` (${checkout.detail})` : ""}`);
    }
  }

  if (COMMIT_PATTERN.test(ref)) {
    const head = await runTool("git", ["rev-parse", "HEAD"], { cwd: cloneDir, timeoutMs: limits.timeoutMs, env: gitEnv });
    if (!head.ok) return fail(`${label}: ${describeToolFailure("git", head)}`);
    const headSha = head.stdout.trim().toLowerCase();
    if (!headSha.startsWith(ref.toLowerCase())) {
      return fail(`${label}: git checkout HEAD ${headSha} does not match the pinned ref ${ref}`);
    }
  }

  const root = locatePluginRoot(cloneDir);
  if (!root) {
    return fail(`${label}: git ${source.url} does not contain a ${MANIFEST_FILENAME} at its root or one level down`);
  }
  return { ok: true, dir: root, cleanup: () => removeTree(tempDir) };
}

/** Create a disposable work tree, run the materializer, and never leak it on failure. */
async function materializeInTempTree(
  label: string,
  limits: FetchLimits,
  action: (tempDir: string) => Promise<CatalogFetchResult>,
): Promise<CatalogFetchResult> {
  let tempDir: string;
  try {
    tempDir = createTempDir(limits.tmpRoot);
  } catch (error) {
    return fail(`${label}: failed to create a temporary directory: ${errorMessage(error)}`);
  }
  let result: CatalogFetchResult;
  try {
    result = await action(tempDir);
  } catch (error) {
    removeTree(tempDir);
    return fail(`${label}: ${errorMessage(error)}`);
  }
  if (!result.ok) removeTree(tempDir);
  return result;
}

/**
 * Resolve one catalog entry to a plugin source directory.
 *
 * `dir` returns the source folder itself; `tarball`/`git` return a folder inside
 * a disposable temp tree and the caller must invoke `cleanup` once it has
 * installed from it. The returned directory is not installed, trusted or run.
 */
export async function materializeCatalogSource(
  entry: CatalogEntry,
  options: CatalogFetchOptions = {},
): Promise<CatalogFetchResult> {
  const label = `catalog entry "${entry.id}"`;
  const limits = resolveLimits(options);
  const source = entry.source;
  if (!source || typeof source !== "object") return fail(`${label}: has no source`);

  switch (source.kind) {
    case "dir":
      return materializeDirSource(source, label);
    case "tarball":
      return materializeInTempTree(label, limits, (tempDir) => materializeTarballSource(source, tempDir, limits, label));
    case "git":
      return materializeInTempTree(label, limits, (tempDir) => materializeGitSource(source, tempDir, limits, label));
    default:
      return fail(`${label}: unsupported source kind "${String((source as { kind?: unknown }).kind)}"`);
  }
}
