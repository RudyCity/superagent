/**
 * Signed agent provenance for authored plugins.
 *
 * A manifest's `author` field is self-declared: an agent can scaffold a plugin
 * with `author: "agent"`, drop the field again, and previously the host would
 * promote the plugin to `user` trust. The provenance record is written once at
 * scaffold time and binds the plugin id and version to an HMAC computed with
 * the local master key (same key material as the encrypted config store).
 *
 * The record is not a capability boundary by itself — an agent with filesystem
 * access can delete it. It exists so the host can detect *silent* manifest
 * tampering and keep the plugin at `agent` trust. Deleting the record and the
 * `author` field still falls back to `user` trust, which is exactly why the
 * host also requires an explicit operator trust override before a project-scope
 * plugin may load provider/channel/http/ui surfaces or in-process handlers.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getOrCreateMasterKey } from "../config/secretStore.js";

export const PROVENANCE_FILE = ".provenance.json";

export interface PluginProvenanceRecord {
  id: string;
  version: string;
  author: "agent";
  /** ISO-8601 timestamp for operator display; not part of the HMAC. */
  issuedAt: string;
  /** Hex HMAC-SHA256 over `<id>:<version>:agent`. */
  hmac: string;
}

export function provenanceFilePath(dir: string): string {
  return path.join(dir, PROVENANCE_FILE);
}

function provenanceSubject(id: string, version: string): string {
  return `${id}:${version}:agent`;
}

function signProvenance(id: string, version: string): string {
  const key = getOrCreateMasterKey();
  return crypto.createHmac("sha256", key).update(provenanceSubject(id, version), "utf-8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Write the signed record for an agent-authored plugin. Returns undefined on failure. */
export function recordAgentProvenance(
  dir: string,
  input: { id: string; version: string },
): PluginProvenanceRecord | undefined {
  const id = String(input?.id || "").trim();
  const version = String(input?.version || "").trim();
  if (!id || !version) return undefined;

  try {
    const record: PluginProvenanceRecord = {
      id,
      version,
      author: "agent",
      issuedAt: new Date().toISOString(),
      hmac: signProvenance(id, version),
    };
    fs.mkdirSync(dir, { recursive: true });
    const target = provenanceFilePath(dir);
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
    fs.renameSync(temp, target);
    return record;
  } catch {
    return undefined;
  }
}

/**
 * Read the provenance record. Returns undefined when the file is missing or the
 * shape is invalid; callers must distinguish "absent" (no record) from
 * "present but unreadable" themselves via `fs.existsSync`.
 */
export function readProvenance(dir: string): PluginProvenanceRecord | undefined {
  try {
    const raw = fs.readFileSync(provenanceFilePath(dir), "utf-8");
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) return undefined;
    if (typeof parsed.id !== "string" || !parsed.id) return undefined;
    if (typeof parsed.version !== "string" || !parsed.version) return undefined;
    if (parsed.author !== "agent") return undefined;
    if (typeof parsed.hmac !== "string" || !/^[0-9a-f]{64}$/i.test(parsed.hmac)) return undefined;
    return {
      id: parsed.id,
      version: parsed.version,
      author: "agent",
      issuedAt: typeof parsed.issuedAt === "string" ? parsed.issuedAt : "",
      hmac: parsed.hmac,
    };
  } catch {
    return undefined;
  }
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf-8");
  const b = Buffer.from(right, "utf-8");
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * True only when the record carries a valid HMAC for exactly this id+version.
 * A missing/corrupt master key, a tampered signature, a stale version or a
 * different plugin id all return false.
 */
export function verifyProvenance(
  record: PluginProvenanceRecord | undefined,
  id: string,
  version: string,
): boolean {
  if (!record) return false;
  if (record.author !== "agent") return false;
  if (record.id !== id || record.version !== version) return false;
  let expected: string;
  try {
    expected = signProvenance(id, version);
  } catch {
    return false;
  }
  return constantTimeEquals(record.hmac, expected);
}

/** True when a verified provenance record marks this plugin directory as agent-authored. */
export function hasVerifiedAgentProvenance(dir: string, id: string, version: string): boolean {
  return verifyProvenance(readProvenance(dir), id, version);
}
