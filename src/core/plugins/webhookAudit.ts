/**
 * Webhook audit trail.
 *
 * Every request that reaches a plugin webhook route is recorded so an operator
 * can prove which external caller was accepted or refused, including requests
 * whose signature verification is delegated to the plugin.
 *
 * The trail lives next to the rest of the operator configuration
 * (`<configRoot>/logs/plugin-webhooks.log`), not in the project tree: the
 * process cwd is attacker-influenced for a server, and webhook payload
 * metadata must not be planted inside a repo where `git add .` could publish
 * it. A single rotated generation (`.1`) bounds disk use; the trail is
 * best-effort and never allowed to break webhook delivery.
 */

import fs from "fs";
import path from "path";
import { getRootConfigDir } from "../config/paths.js";

/** Rotate before appending once the live audit log grows past 4 MiB. */
export const WEBHOOK_AUDIT_MAX_BYTES = 4 * 1024 * 1024;

export interface WebhookAuditEntry {
  pluginId: string;
  routeId: string;
  mode: "core" | "plugin";
  method: string;
  remoteAddress?: string;
  status: number;
  outcome: "delivered" | "rejected" | "error";
  bytes?: number;
  reason?: string;
}

export interface WebhookAuditResult {
  path: string;
  lines: string[];
  matched: boolean;
}

export function webhookAuditPath(): string {
  return path.join(getRootConfigDir(), "logs", "plugin-webhooks.log");
}

/**
 * Rename an oversized live log to `<file>.1`, replacing the previous rotation.
 * A missing log or any filesystem refusal is swallowed: the caller still
 * appends, so a failed rotation can lose history but never the new entry.
 */
function rotateWebhookAuditIfNeeded(file: string): void {
  try {
    if (fs.statSync(file).size <= WEBHOOK_AUDIT_MAX_BYTES) return;
    const rotated = `${file}.1`;
    try {
      // renameSync cannot replace an existing file on Windows; clear it first.
      fs.rmSync(rotated, { force: true });
    } catch {
      // Keep trying the rename: it reports its own failure below.
    }
    fs.renameSync(file, rotated);
  } catch {
    // Missing log, or the rotation is not possible; appending continues.
  }
}

export function logWebhookRequest(entry: WebhookAuditEntry): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    plugin: entry.pluginId,
    route: entry.routeId,
    mode: entry.mode,
    method: entry.method,
    remote: entry.remoteAddress || "unknown",
    status: entry.status,
    outcome: entry.outcome,
    ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
    ...(entry.reason ? { reason: entry.reason } : {}),
  });
  try {
    const file = webhookAuditPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateWebhookAuditIfNeeded(file);
    fs.appendFileSync(file, `${line}\n`, "utf-8");
  } catch {
    // Audit is best-effort; it must never break webhook delivery.
  }
}

/** Tail the audit log, optionally narrowed to one plugin id. */
export function readWebhookAudit(pluginId?: string, maxLines = 80): WebhookAuditResult {
  const file = webhookAuditPath();
  if (!fs.existsSync(file)) return { path: file, lines: [], matched: false };
  try {
    const all = fs.readFileSync(file, "utf-8").split(/\r?\n/).filter(Boolean);
    const needle = (pluginId || "").trim();
    const selected = needle
      ? all.filter((line) => line.includes(`"plugin":"${needle}"`))
      : all;
    return { path: file, lines: selected.slice(-Math.max(1, maxLines)), matched: !needle || selected.length > 0 };
  } catch {
    return { path: file, lines: [], matched: false };
  }
}
