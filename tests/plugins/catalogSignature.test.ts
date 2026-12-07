/**
 * Catalog signature tests (ed25519, no marketplace).
 *
 * The keypair is real (`node:crypto` ed25519) and every test runs against a
 * throwaway config root, so nothing here touches the real `~/.superagent-r` or
 * the network.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addTrustedKey,
  catalogPayloadText,
  catalogSignatureStatus,
  catalogSignatureSummary,
  evaluateCatalogSignature,
  getSignaturePolicy,
  getTrustedKeys,
  parseCatalogSignature,
  removeTrustedKey,
  setSignaturePolicy,
  signCatalogText,
  verifyCatalogSignature,
} from "../../src/core/plugins/catalogSignature.js";
import { CATALOG_SCHEMA, loadCatalog, loadCatalogs } from "../../src/core/plugins/catalog.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicDerBase64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");

let savedCwd = "";
let savedConfigDir: string | undefined;
let workspace = "";
let configDir = "";
let indexFile = "";

function catalogDoc(plugins: unknown[] = []): Record<string, unknown> {
  return { schema: CATALOG_SCHEMA, source: "signature fixture", plugins };
}

function bodyText(doc: Record<string, unknown>): string {
  return JSON.stringify(doc, null, 2);
}

/** Sign the body bytes, then publish the document with the signature member added. */
function publishSigned(doc: Record<string, unknown>, keyId = "ops", pem = privatePem): { text: string; body: string } {
  const body = bodyText(doc);
  const signature = signCatalogText(body, pem, keyId);
  const text = JSON.stringify({ ...doc, signature }, null, 2);
  return { text, body };
}

function dirEntry(id = "widget", version = "1.0.0"): unknown {
  return {
    id,
    name: id,
    version,
    description: `${id} fixture`,
    tags: ["fixture"],
    source: { kind: "dir", path: path.join(workspace, "sources", id) },
  };
}

function writeIndex(text: string): void {
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, text, "utf-8");
}

beforeEach(() => {
  savedCwd = process.cwd();
  savedConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-signature-"));
  configDir = path.join(workspace, "config");
  fs.mkdirSync(configDir, { recursive: true });
  process.env.SUPERAGENT_CONFIG_DIR = configDir;
  clearModelConfigCache();
  indexFile = path.join(workspace, "plugins", "index.json");
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(savedCwd);
  if (savedConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = savedConfigDir;
  clearModelConfigCache();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("catalog signature primitives", () => {
  it("signs and verifies the exact published bytes", () => {
    const doc = catalogDoc([dirEntry()]);
    const { text, body } = publishSigned(doc);
    const signature = (JSON.parse(text) as any).signature;

    expect(signature.algorithm).toBe("ed25519");
    expect(signature.keyId).toBe("ops");
    expect(Buffer.from(signature.value, "base64")).toHaveLength(64);
    // The payload is the published text minus the signature member — byte exact.
    expect(catalogPayloadText(text)).toBe(body);
    expect(verifyCatalogSignature(text, signature, publicPem)).toEqual({ valid: true });
    expect(verifyCatalogSignature(body, signature, publicPem)).toEqual({ valid: true });
    // Whitespace outside the root document is not part of the signed bytes.
    expect(catalogPayloadText(`\uFEFF${text}\n`)).toBe(body);
    expect(verifyCatalogSignature(`${text}\n`, signature, publicPem)).toEqual({ valid: true });
  });

  it("rejects tampered bytes", () => {
    const signature = signCatalogText(bodyText(catalogDoc([dirEntry()])), privatePem, "ops");
    const tampered = bodyText(catalogDoc([dirEntry("widget", "9.9.9")]));
    const result = verifyCatalogSignature(tampered, signature, publicPem);
    expect(result.valid).toBe(false);
    expect(result.error).toContain("does not match");
  });

  it("accepts a trusted key stored as base64 DER SPKI as well as PEM", () => {
    const { text } = publishSigned(catalogDoc([dirEntry()]));
    const signature = (JSON.parse(text) as any).signature;
    expect(verifyCatalogSignature(text, signature, publicDerBase64).valid).toBe(true);
  });

  it("rejects malformed signature members before touching a key", () => {
    expect(parseCatalogSignature({ schema: CATALOG_SCHEMA })).toEqual({ present: false });
    expect(parseCatalogSignature({ signature: { algorithm: "rsa", keyId: "k", value: "abc" } })).toMatchObject({
      present: true,
      error: expect.stringContaining("unsupported signature algorithm"),
    });
    expect(parseCatalogSignature({ signature: { algorithm: "ed25519", value: "abc" } })).toMatchObject({
      present: true,
      error: expect.stringContaining("keyId"),
    });
    expect(
      parseCatalogSignature({ signature: { algorithm: "ed25519", keyId: "k", value: "not-base64!!" } }),
    ).toMatchObject({ present: true, error: expect.stringContaining("base64") });
    expect(
      parseCatalogSignature({ signature: { algorithm: "ed25519", keyId: "k", value: Buffer.alloc(32).toString("base64") } }),
    ).toMatchObject({ present: true, error: expect.stringContaining("64 bytes") });
    expect(parseCatalogSignature({ signature: { algorithm: "ed25519", keyId: "k", value: "AAAA" } })).toMatchObject({
      present: true,
      error: expect.stringContaining("64 bytes"),
    });
    expect(parseCatalogSignature({ signature: "nope" })).toMatchObject({
      present: true,
      error: expect.stringContaining("JSON object"),
    });
  });

  it("classifies unsigned, valid, invalid, unknown-key and malformed documents", () => {
    const unsigned = catalogDoc([dirEntry()]);
    expect(catalogSignatureStatus(bodyText(unsigned), unsigned).status).toBe("unsigned");

    const signed = publishSigned(catalogDoc([dirEntry()]));
    addTrustedKey("ops", publicPem);
    expect(catalogSignatureStatus(signed.text, JSON.parse(signed.text)).status).toBe("valid");

    const tampered = signed.text.replace("1.0.0", "2.0.0");
    const invalid = catalogSignatureStatus(tampered, JSON.parse(tampered));
    expect(invalid.status).toBe("invalid");
    expect(invalid.keyId).toBe("ops");

    removeTrustedKey("ops");
    expect(catalogSignatureStatus(signed.text, JSON.parse(signed.text)).status).toBe("unknown-key");

    const malformedText = JSON.stringify({ ...catalogDoc([]), signature: { algorithm: "ed25519", keyId: "ops" } }, null, 2);
    expect(catalogSignatureStatus(malformedText, JSON.parse(malformedText)).status).toBe("malformed");
  });

  it("turns a document status into a policy decision", () => {
    expect(evaluateCatalogSignature({ status: "unsigned" }, "if-signed")).toMatchObject({ accepted: true });
    expect(evaluateCatalogSignature({ status: "unsigned" }, "require")).toMatchObject({
      accepted: false,
      code: "catalog_signature_unsigned",
    });
    expect(evaluateCatalogSignature({ status: "valid", keyId: "ops" }, "require")).toMatchObject({ accepted: true });
    expect(evaluateCatalogSignature({ status: "invalid", keyId: "ops" }, "if-signed")).toMatchObject({
      accepted: false,
      code: "catalog_signature_invalid",
    });
    expect(evaluateCatalogSignature({ status: "unknown-key", keyId: "ops" }, "if-signed")).toMatchObject({
      accepted: false,
      code: "catalog_signature_unknown_key",
    });
    expect(evaluateCatalogSignature({ status: "malformed" }, "require")).toMatchObject({
      accepted: false,
      code: "catalog_signature_malformed",
    });
    // "off" never refuses anything, even a bad signature.
    expect(evaluateCatalogSignature({ status: "invalid" }, "off")).toMatchObject({ accepted: true });
    expect(catalogSignatureSummary({ status: "valid", keyId: "ops" })).toContain('valid (key "ops")');
    expect(catalogSignatureSummary({ status: "unsigned" })).toBe("unsigned");
  });
});

describe("trusted keys and signature policy (model-config.json → plugins.catalog)", () => {
  it("persists trusted keys under plugins.catalog.trustedKeys", () => {
    expect(getTrustedKeys()).toEqual({});
    expect(addTrustedKey("ops", publicPem)).toMatchObject({ ok: true });
    expect(addTrustedKey("ops-der", publicDerBase64)).toMatchObject({ ok: true });
    const keys = getTrustedKeys();
    expect(Object.keys(keys).sort()).toEqual(["ops", "ops-der"]);
    expect(keys.ops).toContain("-----BEGIN PUBLIC KEY-----");

    const configPath = path.join(configDir, "model-config.json");
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(persisted.plugins.catalog.trustedKeys.ops).toContain("BEGIN PUBLIC KEY");

    expect(removeTrustedKey("ops")).toBe(true);
    expect(removeTrustedKey("ops")).toBe(false);
    expect(Object.keys(getTrustedKeys())).toEqual(["ops-der"]);
  });

  it("refuses non-public / non-ed25519 key material", () => {
    expect(addTrustedKey("bad", privatePem)).toMatchObject({ ok: false });
    expect(addTrustedKey("bad", privatePem).error).toContain("private key");
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
    const result = addTrustedKey("rsa", rsaPem);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ed25519");
    expect(addTrustedKey("", publicPem).ok).toBe(false);
    expect(addTrustedKey("bad id!", publicPem).ok).toBe(false);
    expect(getTrustedKeys()).toEqual({});
  });

  it("defaults to if-signed and persists a policy change", () => {
    expect(getSignaturePolicy()).toBe("if-signed");
    setSignaturePolicy("require");
    expect(getSignaturePolicy()).toBe("require");
    const persisted = JSON.parse(fs.readFileSync(path.join(configDir, "model-config.json"), "utf-8"));
    expect(persisted.plugins.catalog.signaturePolicy).toBe("require");
    setSignaturePolicy("off");
    expect(getSignaturePolicy()).toBe("off");
    expect(() => setSignaturePolicy("sometimes" as any)).toThrow(/signaturePolicy/);
  });
});

describe("loader integration: signaturePolicy enforcement", () => {
  it("accepts unsigned indexes under if-signed and refuses them under require", async () => {
    writeIndex(JSON.stringify(catalogDoc([dirEntry()]), null, 2));

    const signed = await loadCatalog(indexFile);
    expect(signed.index?.plugins.map((entry) => entry.id)).toEqual(["widget"]);
    expect(signed.signature?.status).toBe("unsigned");
    expect(signed.issues).toEqual([]);

    setSignaturePolicy("require");
    const refused = await loadCatalog(indexFile);
    expect(refused.index).toBeUndefined();
    expect(refused.signature?.status).toBe("unsigned");
    const signatureIssues = refused.issues.filter((issue) => issue.code.startsWith("catalog_signature_"));
    expect(signatureIssues).toHaveLength(1);
    expect(signatureIssues[0]).toMatchObject({ severity: "error", code: "catalog_signature_unsigned" });

    setSignaturePolicy("off");
    const skipped = await loadCatalog(indexFile);
    expect(skipped.index?.plugins).toHaveLength(1);
  });

  it("loads a trusted signature under every policy", async () => {
    addTrustedKey("ops", publicPem);
    const { text } = publishSigned(catalogDoc([dirEntry()]));
    writeIndex(text);

    for (const policy of ["if-signed", "require", "off"] as const) {
      setSignaturePolicy(policy);
      const loaded = await loadCatalog(indexFile);
      expect(loaded.signature?.status).toBe("valid");
      expect(loaded.index?.plugins).toHaveLength(1);
    }
  });

  it("refuses a tampered index and contributes no entries to loadCatalogs()", async () => {
    addTrustedKey("ops", publicPem);
    const { text } = publishSigned(catalogDoc([dirEntry()]));
    writeIndex(text.replace("1.0.0", "2.0.0"));

    setSignaturePolicy("if-signed");
    const loaded = await loadCatalogs();
    expect(loaded.entries).toEqual([]);
    expect(loaded.sources).toHaveLength(1);
    expect(loaded.sources[0].signature?.status).toBe("invalid");
    expect(loaded.sources[0].entries).toEqual([]);
    const issue = loaded.sources[0].issues.find((entry) => entry.code === "catalog_signature_invalid");
    expect(issue).toMatchObject({ severity: "error" });
    expect(issue?.message).toContain("no entries were loaded");

    // "off" skips verification entirely, so the tampered document still loads.
    setSignaturePolicy("off");
    const skipped = await loadCatalogs();
    expect(skipped.entries.map((entry) => `${entry.id}@${entry.version}`)).toEqual(["widget@2.0.0"]);
  });

  it("refuses an unknown signing key under if-signed", async () => {
    const { text } = publishSigned(catalogDoc([dirEntry()]), "not-trusted");
    writeIndex(text);
    const loaded = await loadCatalog(indexFile);
    expect(loaded.signature?.status).toBe("unknown-key");
    expect(loaded.index).toBeUndefined();
    expect(loaded.issues.filter((issue) => issue.code === "catalog_signature_unknown_key")).toHaveLength(1);
  });
});
