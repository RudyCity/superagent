/**
 * Webhook authentication for plugin-contributed public routes.
 *
 * A public HTTP contribution is a POST webhook. Loopback callers may skip the
 * signature (local bots), any other caller must prove possession of the
 * per-plugin secret with an HMAC header. The secret lives in model-config.json
 * under `plugins.webhookSecrets`, matching the project rule that credentials
 * belong in config files, never the environment.
 *
 * At rest the value is an AES-256-GCM envelope (`enc:v1:...`, see
 * `config/secretStore.ts`), so a copied or backed-up model-config.json does not
 * leak the signing key. Legacy plaintext secrets keep working on read and are
 * eagerly re-encrypted the first time they are read.
 */

import crypto from "crypto";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import { decryptSecret, encryptSecret, isEncrypted } from "../config/secretStore.js";

/** Replay window for signed requests. */
export const MAX_WEBHOOK_SKEW_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_PER_WINDOW = 60;

export const WEBHOOK_SIGNATURE_HEADER = "x-superagent-signature";
export const WEBHOOK_TIMESTAMP_HEADER = "x-superagent-timestamp";
export const WEBHOOK_SECRET_HEADER = "x-superagent-secret";

export type WebhookFailureReason =
  | "no_secret"
  | "missing_signature"
  | "bad_timestamp"
  | "bad_signature"
  | "rate_limited";

export type WebhookVerdict = { ok: true } | { ok: false; reason: WebhookFailureReason };

export interface WebhookVerificationInput {
  pluginId: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  remoteAddress?: string;
  now?: number;
  /** Dispatch already consumed the rate bucket before buffering the body. */
  skipRateLimit?: boolean;
}

const rateBuckets = new Map<string, { windowStart: number; count: number }>();

/**
 * Upper bound on tracked peers before expired windows are swept. A rotating
 * source address (or a long-lived process) must not grow this map forever.
 */
const RATE_BUCKET_SWEEP_THRESHOLD = 512;

export function getWebhookSecret(pluginId: string): string | null {
  try {
    const config = loadModelConfig() as any;
    const stored = config?.plugins?.webhookSecrets?.[pluginId];
    if (typeof stored !== "string" || !stored) return null;
    // Legacy plaintext values pass through `decryptSecret` unchanged. A corrupt
    // envelope decrypts to "" and is treated as "no secret" (fail closed), never
    // as a usable credential.
    const secret = decryptSecret(stored).trim();
    if (!secret) return null;
    // Eager migration: re-write a legacy plaintext secret through the setter
    // (which encrypts) the first time it is read, so a copied config stops
    // leaking the signing key. `setWebhookSecret` never calls back into this
    // getter, so this cannot recurse; a failed write must not turn a readable
    // secret into "no secret", so the plaintext is still returned.
    if (!isEncrypted(stored)) {
      try {
        setWebhookSecret(pluginId, secret);
      } catch {
        // Keep serving the plaintext secret; the next read retries the migration.
      }
    }
    return secret;
  } catch {
    return null;
  }
}

export function setWebhookSecret(pluginId: string, secret: string | null): void {
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.webhookSecrets) config.plugins.webhookSecrets = {};
    const trimmed = typeof secret === "string" ? secret.trim() : "";
    if (trimmed) {
      // `encryptSecret("")` is "", so the stored value is always a real envelope.
      config.plugins.webhookSecrets[pluginId] = isEncrypted(trimmed)
        ? trimmed
        : encryptSecret(trimmed);
    } else {
      delete config.plugins.webhookSecrets[pluginId];
    }
  });
}

export function generateWebhookSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function headerValue(headers: WebhookVerificationInput["headers"], name: string): string {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? "").trim();
  return typeof raw === "string" ? raw.trim() : "";
}

function timingSafeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf-8");
  const b = Buffer.from(right, "utf-8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Canonical signature: `sha256=<hex hmac>` over `${timestamp}.${rawBody}`. */
export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  const digest = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `sha256=${digest}`;
}

/** Drop every bucket whose window has already elapsed. */
function sweepExpiredRateBuckets(now: number): void {
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.windowStart >= RATE_WINDOW_MS) rateBuckets.delete(key);
  }
}

function checkRate(pluginId: string, remoteAddress: string, now: number): boolean {
  const key = `${pluginId}:${remoteAddress || "unknown"}`;
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    // Sweep before inserting so the map stays bounded by live peers, not by
    // every address ever seen.
    if (rateBuckets.size >= RATE_BUCKET_SWEEP_THRESHOLD) sweepExpiredRateBuckets(now);
    rateBuckets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT_PER_WINDOW;
}

/** Shared rate guard; also used for webhooks whose signature a plugin verifies. */
export function checkWebhookRateLimit(pluginId: string, remoteAddress?: string, now = Date.now()): boolean {
  return checkRate(pluginId, remoteAddress || "unknown", now);
}

/** Test seam: reset the in-memory rate buckets. */
export function resetWebhookRateLimits(): void {
  rateBuckets.clear();
}

export function verifyWebhookRequest(input: WebhookVerificationInput): WebhookVerdict {
  const secret = getWebhookSecret(input.pluginId);
  if (!secret) return { ok: false, reason: "no_secret" };

  const now = input.now ?? Date.now();
  if (!input.skipRateLimit && !checkRate(input.pluginId, input.remoteAddress || "unknown", now)) {
    return { ok: false, reason: "rate_limited" };
  }

  const plain = headerValue(input.headers, WEBHOOK_SECRET_HEADER);
  if (plain) {
    // A static bearer secret has no replay protection, so it is only accepted
    // from a loopback caller; networks must use the timestamped HMAC.
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(input.remoteAddress || "");
    if (!loopback) return { ok: false, reason: "bad_signature" };
    return timingSafeEqual(plain, secret) ? { ok: true } : { ok: false, reason: "bad_signature" };
  }

  const signature = headerValue(input.headers, WEBHOOK_SIGNATURE_HEADER);
  if (!signature) return { ok: false, reason: "missing_signature" };

  const timestamp = headerValue(input.headers, WEBHOOK_TIMESTAMP_HEADER);
  if (!/^\d{10,13}$/.test(timestamp)) return { ok: false, reason: "bad_timestamp" };
  const timestampMs = timestamp.length === 10 ? Number(timestamp) * 1000 : Number(timestamp);
  if (Math.abs(now - timestampMs) > MAX_WEBHOOK_SKEW_MS) return { ok: false, reason: "bad_timestamp" };

  const expected = signWebhookPayload(secret, timestamp, input.rawBody);
  return timingSafeEqual(signature, expected) ? { ok: true } : { ok: false, reason: "bad_signature" };
}
