/**
 * Signed static catalog indexes (ed25519, no marketplace).
 *
 * A catalog index is a plain JSON document an operator hosts or keeps on disk.
 * Operators who want to detect a tampered or swapped index can sign it:
 *
 * ```json
 * {
 *   "schema": "superagent.plugins.index/1",
 *   "plugins": [...],
 *   "signature": { "algorithm": "ed25519", "keyId": "ops-2026", "value": "<base64>" }
 * }
 * ```
 *
 * The signature covers the **exact UTF-8 bytes of the index document (the root
 * JSON value) with the top-level `signature` member removed** — that is the
 * only payload that can be byte-exact for an embedded signature (a signature
 * cannot cover itself). The removal is textual, not a re-serialization, so
 * whitespace, key order and formatting inside the document are all part of the
 * signed bytes; whitespace outside it (leading BOM, trailing newline) is not.
 * `catalogPayloadText()` exposes the transformation so tooling can reproduce
 * exactly what is signed.
 *
 * Trust is local: only keys listed under `plugins.catalog.trustedKeys` in
 * `model-config.json` count. `plugins.catalog.signaturePolicy` is
 * `if-signed` (default: a present signature must verify against a trusted key),
 * `require` (unsigned indexes are refused) or `off` (never verify). There is no
 * network fetch of keys and no key material ever leaves the configured config
 * root.
 *
 * Verification uses `node:crypto` (`crypto.verify(null, …)` for ed25519); the
 * digest comparison inside OpenSSL is constant-time, and this module never
 * compares signature bytes with `===`.
 */

import crypto from "node:crypto";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";

export const CATALOG_SIGNATURE_ALGORITHM = "ed25519" as const;
export const DEFAULT_SIGNATURE_POLICY = "if-signed" as const;

/** Trusted key ids: readable, filesystem/config-key safe, bounded. */
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type CatalogSignaturePolicy = "if-signed" | "require" | "off";

export interface CatalogSignature {
  algorithm: typeof CATALOG_SIGNATURE_ALGORITHM;
  keyId: string;
  /** Base64 ed25519 signature over the exact index bytes minus this member. */
  value: string;
}

export type CatalogSignatureParse =
  | { present: false }
  | { present: true; signature: CatalogSignature }
  | { present: true; error: string; keyId?: string };

export type CatalogSignatureDocumentStatus = "unsigned" | "valid" | "invalid" | "unknown-key" | "malformed";

export interface CatalogSignatureStatus {
  status: CatalogSignatureDocumentStatus;
  keyId?: string;
  error?: string;
}

export interface CatalogSignatureDecision {
  policy: CatalogSignaturePolicy;
  accepted: boolean;
  /** Set when the loader must record one structured issue for a refused source. */
  code?:
    | "catalog_signature_unsigned"
    | "catalog_signature_invalid"
    | "catalog_signature_unknown_key"
    | "catalog_signature_malformed";
  reason?: string;
}

export interface TrustedKeyResult {
  ok: boolean;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* -------------------------------------------------------------------------- */
/* Payload bytes (exact index text minus the embedded signature member)        */
/* -------------------------------------------------------------------------- */

/** Index just past the JSON string token that starts at `start` (an opening quote). */
function skipString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === '"') return index + 1;
    index++;
  }
  return text.length;
}

/** Index just past the JSON value that starts at `start`. */
function skipValue(text: string, start: number): number {
  const char = text[start];
  if (char === '"') return skipString(text, start);
  if (char === "{" || char === "[") {
    let depth = 0;
    let index = start;
    while (index < text.length) {
      const current = text[index];
      if (current === '"') {
        index = skipString(text, index);
        continue;
      }
      if (current === "{" || current === "[") {
        depth++;
        index++;
        continue;
      }
      if (current === "}" || current === "]") {
        depth--;
        index++;
        if (depth === 0) return index;
        continue;
      }
      index++;
    }
    return text.length;
  }
  let index = start;
  while (index < text.length && !",}]".includes(text[index])) index++;
  return index;
}

/** Span of one named member of the root object, if present. */
function findTopLevelMember(text: string, key: string): { start: number; end: number } | undefined {
  const rootStart = text.search(/\S/);
  if (rootStart < 0 || text[rootStart] !== "{") return undefined;
  let depth = 0;
  let index = rootStart;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const stringEnd = skipString(text, index);
      if (depth === 1) {
        let cursor = stringEnd;
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
        if (text[cursor] === ":") {
          let keyText = "";
          try {
            keyText = JSON.parse(text.slice(index, stringEnd));
          } catch {
            keyText = "";
          }
          if (keyText === key) {
            let valueStart = cursor + 1;
            while (valueStart < text.length && /\s/.test(text[valueStart])) valueStart++;
            return { start: index, end: skipValue(text, valueStart) };
          }
        }
      }
      index = stringEnd;
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    index++;
  }
  return undefined;
}

/**
 * The exact bytes a catalog signature covers: the root JSON document with the
 * root `signature` member (and the comma that separates it) removed verbatim.
 * Everything inside the document — whitespace, ordering, formatting — is
 * preserved byte for byte, so signing is reproducible and no canonical JSON is
 * invented. Whitespace/BOM surrounding the document is not part of it, so a
 * trailing newline added by an editor does not break a valid signature.
 */
export function catalogPayloadText(indexText: string): string {
  if (typeof indexText !== "string") return indexText;
  const rootStart = indexText.search(/\S/);
  if (rootStart < 0) return "";
  // \s covers a leading BOM as well; slice to the end of the root JSON value.
  const document = indexText.slice(rootStart, skipValue(indexText, rootStart));
  const member = findTopLevelMember(document, "signature");
  if (!member) return document;
  let start = member.start;
  let end = member.end;
  let before = start - 1;
  while (before >= 0 && /\s/.test(document[before])) before--;
  if (before >= 0 && document[before] === ",") {
    start = before;
  } else {
    let after = end;
    while (after < document.length && /\s/.test(document[after])) after++;
    if (document[after] === ",") end = after + 1;
  }
  return document.slice(0, start) + document.slice(end);
}

/* -------------------------------------------------------------------------- */
/* Key handling                                                                */
/* -------------------------------------------------------------------------- */

function loadPublicKey(keyMaterial: string): { key?: crypto.KeyObject; error?: string } {
  const material = typeof keyMaterial === "string" ? keyMaterial.trim() : "";
  if (!material) return { error: "public key must not be empty" };
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(material)) {
    return { error: "expected an ed25519 public key, got a private key" };
  }
  let key: crypto.KeyObject;
  try {
    if (material.includes("-----BEGIN PUBLIC KEY-----")) {
      key = crypto.createPublicKey({ key: material, format: "pem", type: "spki" });
    } else {
      const der = Buffer.from(material.replace(/\s+/g, ""), "base64");
      if (der.length === 0) return { error: "public key is neither PEM nor base64 DER SPKI" };
      key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
    }
  } catch (error) {
    return { error: `public key could not be parsed: ${errorMessage(error)}` };
  }
  if (key.asymmetricKeyType !== "ed25519") {
    return { error: `trusted catalog keys must be ed25519, found "${key.asymmetricKeyType || "(unknown)"}"` };
  }
  return { key };
}

/** Accept PEM or base64 DER SPKI; store the canonical SPKI PEM form. */
export function normalizeTrustedKey(keyMaterial: string): TrustedKeyResult & { pem?: string } {
  const loaded = loadPublicKey(keyMaterial);
  if (!loaded.key) return { ok: false, error: loaded.error };
  try {
    const pem = loaded.key.export({ type: "spki", format: "pem" }).toString().trim();
    return { ok: true, pem };
  } catch (error) {
    return { ok: false, error: `public key could not be re-encoded: ${errorMessage(error)}` };
  }
}

/* -------------------------------------------------------------------------- */
/* Parse / sign / verify                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Read the optional `signature` member of an index document.
 *
 * `{ present: false }` means the index is unsigned. `{ present: true, error }`
 * means a signature member exists but is not a usable ed25519 signature (a
 * refused source, never silently ignored).
 */
export function parseCatalogSignature(raw: unknown): CatalogSignatureParse {
  if (!isRecord(raw)) return { present: false };
  if (!Object.prototype.hasOwnProperty.call(raw, "signature")) return { present: false };
  const value = raw.signature;
  if (value === undefined || value === null) return { present: false };
  if (!isRecord(value)) return { present: true, error: "signature must be a JSON object" };
  const algorithm = asString(value.algorithm).trim().toLowerCase();
  const keyId = asString(value.keyId).trim();
  const signatureValue = asString(value.value).trim();
  if (!algorithm) return { present: true, error: 'signature is missing "algorithm"', keyId: keyId || undefined };
  if (algorithm !== CATALOG_SIGNATURE_ALGORITHM) {
    return {
      present: true,
      error: `unsupported signature algorithm "${algorithm}" (only "ed25519" is accepted)`,
      keyId: keyId || undefined,
    };
  }
  if (!keyId) return { present: true, error: 'signature is missing "keyId"' };
  if (!KEY_ID_PATTERN.test(keyId)) {
    return { present: true, error: `signature keyId "${keyId}" must be 1-64 chars of letters, digits, dot, underscore or dash`, keyId };
  }
  if (!signatureValue) return { present: true, error: 'signature is missing "value"', keyId };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signatureValue) || signatureValue.length % 4 !== 0) {
    return { present: true, error: "signature value is not valid base64", keyId };
  }
  const bytes = Buffer.from(signatureValue, "base64");
  if (bytes.length !== 64) {
    return { present: true, error: `ed25519 signatures are 64 bytes, found ${bytes.length}`, keyId };
  }
  return { present: true, signature: { algorithm: CATALOG_SIGNATURE_ALGORITHM, keyId, value: signatureValue } };
}

/**
 * Sign the exact catalog bytes. `text` is the index document without its
 * signature member; passing an already-signed document is also safe because the
 * payload excludes the embedded member.
 */
export function signCatalogText(text: string, privateKeyPem: string, keyId = "default"): CatalogSignature {
  if (typeof text !== "string") throw new Error("catalog text must be a string");
  const id = typeof keyId === "string" ? keyId.trim() : "";
  if (!KEY_ID_PATTERN.test(id)) {
    throw new Error(`keyId "${id}" must be 1-64 chars of letters, digits, dot, underscore or dash`);
  }
  const material = typeof privateKeyPem === "string" ? privateKeyPem.trim() : "";
  if (!material) throw new Error("private key must not be empty");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: material, format: "pem" });
  } catch (error) {
    throw new Error(`private key could not be parsed: ${errorMessage(error)}`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`catalog signing keys must be ed25519, found "${key.asymmetricKeyType || "(unknown)"}"`);
  }
  const payload = Buffer.from(catalogPayloadText(text), "utf-8");
  const value = crypto.sign(null, payload, key).toString("base64");
  return { algorithm: CATALOG_SIGNATURE_ALGORITHM, keyId: id, value };
}

/**
 * Verify one signature over the exact index bytes.
 *
 * `crypto.verify` performs the ed25519 digest comparison in constant time; no
 * byte-wise equality is done in JavaScript. Any parse/type error is a `false`
 * result with an explanatory `error`, never a throw.
 */
export function verifyCatalogSignature(
  indexText: string,
  signature: CatalogSignature,
  publicKeyPem: string,
): { valid: boolean; error?: string } {
  if (!signature || signature.algorithm !== CATALOG_SIGNATURE_ALGORITHM) {
    return { valid: false, error: "unsupported signature algorithm" };
  }
  const loaded = loadPublicKey(publicKeyPem);
  if (!loaded.key) return { valid: false, error: loaded.error };
  let signatureBytes: Buffer;
  try {
    signatureBytes = Buffer.from(String(signature.value || ""), "base64");
  } catch {
    return { valid: false, error: "signature value is not valid base64" };
  }
  if (signatureBytes.length !== 64) {
    return { valid: false, error: `ed25519 signatures are 64 bytes, found ${signatureBytes.length}` };
  }
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(catalogPayloadText(indexText), "utf-8"), loaded.key, signatureBytes);
  } catch (error) {
    return { valid: false, error: `signature verification failed: ${errorMessage(error)}` };
  }
  return valid ? { valid: true } : { valid: false, error: "signature does not match the index bytes" };
}

/**
 * Generate a fresh ed25519 signing keypair in PEM form. The private key is only
 * returned to the caller; nothing is persisted and nothing is trusted yet.
 */
export function generateCatalogSigningKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim() + "\n",
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString().trim() + "\n",
  };
}

/** Derive the SPKI public key PEM from an ed25519 private key PEM. */
export function deriveCatalogPublicKey(privateKeyPem: string): { ok: true; publicKeyPem: string } | { ok: false; error: string } {
  const material = typeof privateKeyPem === "string" ? privateKeyPem.trim() : "";
  if (!material) return { ok: false, error: "private key must not be empty" };
  try {
    const privateKey = crypto.createPrivateKey({ key: material, format: "pem" });
    if (privateKey.asymmetricKeyType !== "ed25519") {
      return { ok: false, error: `catalog signing keys must be ed25519, found "${privateKey.asymmetricKeyType || "(unknown)"}"` };
    }
    const publicKey = crypto.createPublicKey(privateKey);
    return { ok: true, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString().trim() + "\n" };
  } catch (error) {
    return { ok: false, error: `private key could not be parsed: ${errorMessage(error)}` };
  }
}

/**
 * Insert or replace the root `signature` member without touching any other byte
 * of the document. The invariant: `catalogPayloadText(result.text)` must equal
 * `catalogPayloadText(indexText)`, so a signature produced over the payload stays
 * valid after the member is embedded.
 */
export function applyCatalogSignature(
  indexText: string,
  keyId: string,
  signatureBase64: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const id = typeof keyId === "string" ? keyId.trim() : "";
  if (!KEY_ID_PATTERN.test(id)) {
    return { ok: false, error: `keyId "${id}" must be 1-64 chars of letters, digits, dot, underscore or dash` };
  }
  const value = typeof signatureBase64 === "string" ? signatureBase64.trim() : "";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || Buffer.from(value, "base64").length !== 64) {
    return { ok: false, error: "signature must be a base64 ed25519 signature (64 bytes)" };
  }

  const rootStart = indexText.search(/\S/);
  if (rootStart < 0) return { ok: false, error: "index text is empty" };
  const rootEnd = skipValue(indexText, rootStart);
  const document = indexText.slice(rootStart, rootEnd);
  try {
    const parsed = JSON.parse(document);
    if (!isRecord(parsed)) return { ok: false, error: "index root must be a JSON object" };
  } catch (error) {
    return { ok: false, error: `index is not valid JSON: ${errorMessage(error)}` };
  }

  const memberText = `"signature":{"algorithm":"${CATALOG_SIGNATURE_ALGORITHM}","keyId":${JSON.stringify(id)},"value":${JSON.stringify(value)}}`;
  const existing = findTopLevelMember(document, "signature");
  let signedDocument: string;
  if (existing) {
    signedDocument = document.slice(0, existing.start) + memberText + document.slice(existing.end);
  } else {
    const close = document.length - 1;
    if (document[close] !== "}") return { ok: false, error: "index root object has no closing brace" };
    const inner = document.slice(0, close);
    const hasMembers = /\S/.test(inner.slice(1));
    signedDocument = inner + (hasMembers ? "," : "") + memberText + "}";
  }

  const expectedPayload = catalogPayloadText(indexText);
  if (catalogPayloadText(signedDocument) !== expectedPayload) {
    return { ok: false, error: "signature member would change the signed payload bytes" };
  }
  try {
    JSON.parse(signedDocument);
  } catch (error) {
    return { ok: false, error: `signed index is not valid JSON: ${errorMessage(error)}` };
  }
  return { ok: true, text: indexText.slice(0, rootStart) + signedDocument + indexText.slice(rootEnd) };
}

/* -------------------------------------------------------------------------- */
/* Trust store + policy (model-config.json → plugins.catalog)                  */
/* -------------------------------------------------------------------------- */

function catalogConfig(config: any): Record<string, unknown> | undefined {
  const catalog = config?.plugins?.catalog;
  return isRecord(catalog) ? catalog : undefined;
}

export function getTrustedKeys(): Record<string, string> {
  try {
    const trusted = catalogConfig(loadModelConfig())?.trustedKeys;
    if (!isRecord(trusted)) return {};
    const keys: Record<string, string> = {};
    for (const [keyId, material] of Object.entries(trusted)) {
      if (!KEY_ID_PATTERN.test(keyId)) continue;
      if (typeof material !== "string" || material.trim() === "") continue;
      keys[keyId] = material.trim();
    }
    return keys;
  } catch {
    // A broken config must degrade to "no keys" (fail closed for signatures).
    return {};
  }
}

export function addTrustedKey(keyId: string, keyMaterial: string): TrustedKeyResult {
  const id = typeof keyId === "string" ? keyId.trim() : "";
  if (!id) return { ok: false, error: "keyId must not be empty" };
  if (!KEY_ID_PATTERN.test(id)) {
    return { ok: false, error: `keyId "${id}" must be 1-64 chars of letters, digits, dot, underscore or dash` };
  }
  const normalized = normalizeTrustedKey(keyMaterial);
  if (!normalized.ok || !normalized.pem) return { ok: false, error: normalized.error || "public key is not usable" };
  try {
    mutateModelConfig((config: any) => {
      if (!config.plugins) config.plugins = {};
      if (!config.plugins.catalog) config.plugins.catalog = {};
      const trusted = isRecord(config.plugins.catalog.trustedKeys) ? config.plugins.catalog.trustedKeys : {};
      trusted[id] = normalized.pem;
      config.plugins.catalog.trustedKeys = trusted;
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `trusted key could not be stored: ${errorMessage(error)}` };
  }
}

export function removeTrustedKey(keyId: string): boolean {
  const id = typeof keyId === "string" ? keyId.trim() : "";
  if (!id) return false;
  try {
    let removed = false;
    mutateModelConfig((config: any) => {
      const trusted = config?.plugins?.catalog?.trustedKeys;
      if (!isRecord(trusted) || !Object.prototype.hasOwnProperty.call(trusted, id)) return;
      delete trusted[id];
      removed = true;
      if (Object.keys(trusted).length === 0) delete config.plugins.catalog.trustedKeys;
    });
    return removed;
  } catch {
    return false;
  }
}

/** Normalize an operator-provided policy string; undefined for anything unknown. */
export function normalizeSignaturePolicy(value: unknown): CatalogSignaturePolicy | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "if-signed" || normalized === "ifsigned") return "if-signed";
  if (normalized === "require" || normalized === "required") return "require";
  if (normalized === "off" || normalized === "none" || normalized === "skip") return "off";
  return undefined;
}

export function getSignaturePolicy(): CatalogSignaturePolicy {
  try {
    const configured = normalizeSignaturePolicy(catalogConfig(loadModelConfig())?.signaturePolicy);
    return configured ?? DEFAULT_SIGNATURE_POLICY;
  } catch {
    return DEFAULT_SIGNATURE_POLICY;
  }
}

export function setSignaturePolicy(policy: CatalogSignaturePolicy): void {
  const normalized = normalizeSignaturePolicy(policy);
  if (!normalized) throw new Error('signaturePolicy must be "if-signed", "require" or "off"');
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.catalog) config.plugins.catalog = {};
    config.plugins.catalog.signaturePolicy = normalized;
  });
}

/* -------------------------------------------------------------------------- */
/* Status + policy decision                                                    */
/* -------------------------------------------------------------------------- */

/**
 * How a document's signature looks against the *configured* trust set.
 *
 * This deliberately ignores the configured policy: `require`-refuses-unsigned
 * and `off`-never-verifies are policy decisions applied by
 * `evaluateCatalogSignature`, so `/plugin catalog verify` can show both the
 * document's cryptographic state and what the policy does with it.
 */
export function catalogSignatureStatus(indexText: string, rawDoc: unknown): CatalogSignatureStatus {
  const parsed = parseCatalogSignature(rawDoc);
  if (!parsed.present) return { status: "unsigned" };
  if ("error" in parsed) return { status: "malformed", keyId: parsed.keyId, error: parsed.error };
  const signature = parsed.signature;
  const trusted = getTrustedKeys();
  const material = trusted[signature.keyId];
  if (!material) {
    return {
      status: "unknown-key",
      keyId: signature.keyId,
      error: `signing key "${signature.keyId}" is not in plugins.catalog.trustedKeys`,
    };
  }
  const result = verifyCatalogSignature(indexText, signature, material);
  return result.valid
    ? { status: "valid", keyId: signature.keyId }
    : { status: "invalid", keyId: signature.keyId, error: result.error };
}

/** Apply a policy to a document status. A refusal carries the single issue code. */
export function evaluateCatalogSignature(
  status: CatalogSignatureStatus,
  policy: CatalogSignaturePolicy = getSignaturePolicy(),
): CatalogSignatureDecision {
  if (policy === "off") return { policy, accepted: true, reason: "signaturePolicy is \"off\"" };
  if (status.status === "valid") return { policy, accepted: true };
  if (status.status === "unsigned") {
    if (policy === "require") {
      return {
        policy,
        accepted: false,
        code: "catalog_signature_unsigned",
        reason: 'signaturePolicy is "require" and the index is unsigned',
      };
    }
    return { policy, accepted: true };
  }
  if (status.status === "unknown-key") {
    return {
      policy,
      accepted: false,
      code: "catalog_signature_unknown_key",
      reason: status.error || "the signing key is not trusted",
    };
  }
  if (status.status === "malformed") {
    return {
      policy,
      accepted: false,
      code: "catalog_signature_malformed",
      reason: status.error || "the index signature is malformed",
    };
  }
  return {
    policy,
    accepted: false,
    code: "catalog_signature_invalid",
    reason: status.error || "the index signature is invalid",
  };
}

/** Human-readable one-liner for CLI/doctor output. */
export function catalogSignatureSummary(status: CatalogSignatureStatus): string {
  switch (status.status) {
    case "unsigned":
      return "unsigned";
    case "valid":
      return `valid (key "${status.keyId}")`;
    case "invalid":
      return `invalid${status.keyId ? ` (key "${status.keyId}")` : ""}${status.error ? `: ${status.error}` : ""}`;
    case "unknown-key":
      return `unknown key "${status.keyId}"${status.error ? `: ${status.error}` : ""}`;
    case "malformed":
      return `malformed${status.error ? `: ${status.error}` : ""}`;
    default:
      return "unknown";
  }
}
