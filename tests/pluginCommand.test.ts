import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import { pluginCommand } from "../src/core/commands/pluginCommand.js";
import {
  getActiveHooksForProject,
  pluginHost,
  saveActiveHooksForProject,
} from "../src/core/plugins/host.js";
import { clearModelConfigCache } from "../src/core/config/jsonConfig.js";
import { _resetSecretStoreForTests } from "../src/core/config/secretStore.js";
import { ChatLine, SlashCommandContext } from "../src/core/commands/types.js";
import { PLUGIN_SCHEMA_V2 } from "../src/core/plugins/manifest.js";
import { CATALOG_SCHEMA } from "../src/core/plugins/catalog.js";
import { setSignaturePolicy, signCatalogText } from "../src/core/plugins/catalogSignature.js";
import { setTrustOverride } from "../src/core/plugins/trust.js";
import { recordAgentProvenance } from "../src/core/plugins/pluginProvenance.js";

const catalogKeyPair = crypto.generateKeyPairSync("ed25519");
const catalogPublicPem = catalogKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const catalogPrivatePem = catalogKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const catalogPublicDer = catalogKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");

let originalCwd: string;
let originalConfigDir: string | undefined;
let tempDir: string;
let configDir: string;
let pluginDir: string;

function liveLine(lines: ChatLine[]): string {
  return lines.map((line) => line.content).join("\n");
}

function context(lines: ChatLine[]): SlashCommandContext {
  return {
    addLine: (line) => lines.push(line),
    exit: () => {},
    agent: null,
  };
}

describe("/plugin command surface", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-command-"));
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-config-"));
    process.env.SUPERAGENT_CONFIG_DIR = configDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    // A project plugin exposing a public webhook needs an explicit operator
    // trust grant before it may load.
    setTrustOverride("demo", "user");
    pluginDir = path.join(tempDir, "plugins", "demo");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify(
        {
          $schema: PLUGIN_SCHEMA_V2,
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          description: "Demo plugin fixture.",
          kind: ["tool", "command", "http"],
          config: { defaults: { greeting: "hello", apiToken: "manifest-token" } },
          contributes: {
            tools: [
              {
                name: "demo_tool",
                description: "Fixture tool.",
                parameters: { type: "object", properties: {} },
                run: { exec: "echo demo" },
              },
            ],
            commands: [{ name: "demo-cmd", description: "Fixture command.", run: { exec: "echo cmd" } }],
            http: [
              {
                id: "hook",
                method: "POST",
                path: "hook",
                auth: "public",
                verify: "plugin",
                maxBodyBytes: 1048576,
                run: { import: "handle" },
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    process.chdir(tempDir);
    saveActiveHooksForProject(tempDir, ["demo"]);
    pluginHost.reload();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      saveActiveHooksForProject(tempDir, []);
      fs.rmSync(tempDir, { recursive: true, force: true });
    } finally {
      pluginCommand.execute("list", context([]));
      if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
      clearModelConfigCache();
      _resetSecretStoreForTests();
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("lists discovered plugins with status and contribution kinds", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("list", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Plugins");
    expect(output).toContain("1 loaded");
    expect(output).toContain("demo");
    expect(output).toContain("active");
    expect(output).toContain("kinds: tool,command,http");
  });

  it("shows contribution details for a single plugin", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("info demo", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Plugin: demo");
    expect(output).toContain("Tools: demo_tool");
    expect(output).toContain("Commands: /demo-cmd");
  });

  it("disables and re-enables a plugin through the persisted active list", async () => {
    const disableLines: ChatLine[] = [];
    await pluginCommand.execute("disable demo", context(disableLines));
    expect(liveLine(disableLines)).toContain('Disabled plugin "demo"');
    expect(getActiveHooksForProject(tempDir)).toEqual([]);

    const enableLines: ChatLine[] = [];
    await pluginCommand.execute("enable demo", context(enableLines));
    expect(liveLine(enableLines)).toContain('Enabled plugin "demo"');
    expect(getActiveHooksForProject(tempDir)).toContain("demo");
  });

  it("rejects unknown subcommands and unknown plugin ids", async () => {
    const usageLines: ChatLine[] = [];
    await pluginCommand.execute("frobnicate", context(usageLines));
    expect(liveLine(usageLines)).toContain("Usage:");

    const missingLines: ChatLine[] = [];
    await pluginCommand.execute("info does-not-exist", context(missingLines));
    expect(missingLines.some((line) => line.type === "error")).toBe(true);
  });

  it("reports runtime health and trust in doctor output", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("doctor", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Plugins:");
    expect(output).toContain("Registered");
    expect(output).toContain("Trust");
  });

  it("tails the plugin log", async () => {
    const logFile = path.join(tempDir, "plugins", "hooks.log");
    fs.writeFileSync(logFile, "[entry] plugin executed\n");

    const lines: ChatLine[] = [];
    await pluginCommand.execute("logs 10", context(lines));
    expect(liveLine(lines)).toContain("plugin executed");
  });

  it("promotes a staged plugin only on an explicit enable", async () => {
    const stagedDir = path.join(tempDir, "plugins", ".staging", "promoted");
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.writeFileSync(
      path.join(stagedDir, "plugin.json"),
      JSON.stringify({
        $schema: PLUGIN_SCHEMA_V2,
        id: "promoted",
        name: "promoted",
        version: "1.0.0",
        description: "Staged fixture.",
        kind: ["tool"],
        author: "agent",
        contributes: {
          tools: [
            {
              name: "promoted_tool",
              description: "Fixture.",
              parameters: { type: "object", properties: {} },
              run: { exec: "node index.js" },
            },
          ],
        },
      }),
    );

    const lines: ChatLine[] = [];
    await pluginCommand.execute("enable promoted", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Promoted staged plugin");
    expect(output).toContain("Enabled plugin");
    expect(fs.existsSync(path.join(tempDir, "plugins", "promoted", "plugin.json"))).toBe(true);
    expect(fs.existsSync(stagedDir)).toBe(false);
  });

  it("shows public webhook route verification and body cap in info", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("info demo", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Public webhooks: 1");
    expect(output).toContain("/api/plugin/demo/hook");
    expect(output).toContain("auth=public");
    expect(output).toContain("verify=plugin");
    expect(output).toContain("maxBodyBytes=1048576");
  });

  it("sets, reads, redacts and clears plugin config", async () => {
    const initialLines: ChatLine[] = [];
    await pluginCommand.execute("config demo", context(initialLines));
    const initial = liveLine(initialLines);
    expect(initial).toContain('Config for "demo"');
    expect(initial).toContain("greeting = hello");
    expect(initial).toContain("apiToken = (set)");

    const setLines: ChatLine[] = [];
    await pluginCommand.execute("config demo greeting hola", context(setLines));
    expect(liveLine(setLines)).toContain('Set "demo.greeting" = hola');

    const retriesLines: ChatLine[] = [];
    await pluginCommand.execute("config demo retries 3", context(retriesLines));
    const enabledLines: ChatLine[] = [];
    await pluginCommand.execute("config demo enabled true", context(enabledLines));

    const getLines: ChatLine[] = [];
    await pluginCommand.execute("config demo greeting", context(getLines));
    expect(liveLine(getLines)).toContain('Config "demo.greeting" = hola');

    const secretLines: ChatLine[] = [];
    await pluginCommand.execute("config demo apiToken super-secret-token", context(secretLines));
    const secretOutput = liveLine(secretLines);
    expect(secretOutput).toContain('Set "demo.apiToken" = (set)');
    expect(secretOutput).not.toContain("super-secret-token");

    const readSecretLines: ChatLine[] = [];
    await pluginCommand.execute("config demo apiToken", context(readSecretLines));
    expect(liveLine(readSecretLines)).toContain('Config "demo.apiToken" = (set)');
    expect(liveLine(readSecretLines)).not.toContain("super-secret-token");

    const persistedRaw = fs.readFileSync(path.join(configDir, "model-config.json"), "utf-8");
    expect(persistedRaw).not.toContain("super-secret-token");
    expect(persistedRaw).not.toContain('"greeting": "hola"');
    expect(persistedRaw).toContain("enc:v1:");
    const persisted = JSON.parse(persistedRaw);
    expect(persisted.plugins.config.demo.retries).toBe(3);
    expect(persisted.plugins.config.demo.enabled).toBe(true);
    expect(typeof persisted.plugins.config.demo.greeting).toBe("string");
    expect(persisted.plugins.config.demo.greeting).not.toBe("hola");

    const clearOneLines: ChatLine[] = [];
    await pluginCommand.execute("config demo greeting --clear", context(clearOneLines));
    expect(liveLine(clearOneLines)).toContain('Cleared override "demo.greeting"');

    const afterClearLines: ChatLine[] = [];
    await pluginCommand.execute("config demo greeting", context(afterClearLines));
    expect(liveLine(afterClearLines)).toContain('Config "demo.greeting" = hello');

    const clearAllLines: ChatLine[] = [];
    await pluginCommand.execute("config demo --clear", context(clearAllLines));
    expect(liveLine(clearAllLines)).toContain('Cleared all operator overrides for "demo"');

    const cleared = JSON.parse(fs.readFileSync(path.join(configDir, "model-config.json"), "utf-8"));
    expect(cleared.plugins?.config?.demo).toBeUndefined();
  });

  it("rejects config for an unknown plugin", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("config does-not-exist", context(lines));
    expect(lines.some((line) => line.type === "error")).toBe(true);
  });

  it("tails the webhook audit trail, including the empty case", async () => {
    const allLines: ChatLine[] = [];
    await pluginCommand.execute("webhooks", context(allLines));
    const all = liveLine(allLines);
    expect(all).toContain("No webhook audits recorded yet");
    expect(all).toContain("webhooks.log");

    const filteredLines: ChatLine[] = [];
    await pluginCommand.execute("webhooks demo", context(filteredLines));
    const filtered = liveLine(filteredLines);
    expect(filtered).toContain('No webhook audit entries for "demo" yet');
    expect(filtered).toContain("webhooks.log");
  });

  it("shows, sets and clears the operator trust override", async () => {
    const readLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo", context(readLines));
    const read = liveLine(readLines);
    expect(read).toContain("Plugin: demo");
    expect(read).toContain("scope: project");
    expect(read).toContain("Resolved trust: user");
    expect(read).toContain("Operator override: user (plugins.trust.demo)");
    expect(read).toContain("Runtime-surface grant required: yes");
    expect(read).toContain("Runtime-surface grant: set (user)");
    expect(read).toContain("Operator config overrides:");

    const setLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo agent", context(setLines));
    const set = liveLine(setLines);
    expect(set).toContain('Set operator trust override for "demo": agent (plugins.trust.demo)');
    expect(set).toContain("Resolved trust: agent");
    const setPersisted = JSON.parse(fs.readFileSync(path.join(configDir, "model-config.json"), "utf-8"));
    expect(setPersisted.plugins.trust.demo).toBe("agent");

    const afterSetLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo", context(afterSetLines));
    expect(liveLine(afterSetLines)).toContain("Operator override: agent (plugins.trust.demo)");

    const clearLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo --clear", context(clearLines));
    const clear = liveLine(clearLines);
    expect(clear).toContain('Cleared operator trust override for "demo".');
    expect(clear).toContain("Fallback trust: user");
    expect(clear).toContain("Runtime-surface grant is now missing");
    const clearedPersisted = JSON.parse(fs.readFileSync(path.join(configDir, "model-config.json"), "utf-8"));
    expect(clearedPersisted.plugins?.trust?.demo).toBeUndefined();

    const fallbackLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo", context(fallbackLines));
    const fallback = liveLine(fallbackLines);
    expect(fallback).toContain("Operator override: none");
    expect(fallback).toContain("Runtime-surface grant: missing");
  });

  it("rejects trust and provenance for an unknown plugin or bad arguments", async () => {
    const unknownTrustLines: ChatLine[] = [];
    await pluginCommand.execute("trust does-not-exist", context(unknownTrustLines));
    expect(unknownTrustLines.some((line) => line.type === "error")).toBe(true);

    const badLevelLines: ChatLine[] = [];
    await pluginCommand.execute("trust demo staged", context(badLevelLines));
    expect(liveLine(badLevelLines)).toContain("Usage: /plugin trust <id>");

    const missingIdLines: ChatLine[] = [];
    await pluginCommand.execute("provenance", context(missingIdLines));
    expect(liveLine(missingIdLines)).toContain("Usage: /plugin provenance [verify] <id>");

    const unknownProvenanceLines: ChatLine[] = [];
    await pluginCommand.execute("provenance does-not-exist", context(unknownProvenanceLines));
    expect(unknownProvenanceLines.some((line) => line.type === "error")).toBe(true);
  });

  it("reports a missing provenance record as (none)", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("provenance demo", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Provenance file:");
    expect(output).toContain("Record: (none)");
    expect(output).toContain("ID/version match: n/a");
    expect(output).toContain("Signature: n/a");
    expect(output).toContain("Manifest author: (none)");
    expect(output).toContain("Effective trust: user");
  });

  it("verifies a signed provenance record for the plugin", async () => {
    const record = recordAgentProvenance(pluginDir, { id: "demo", version: "1.0.0" });
    expect(record).toBeDefined();

    const lines: ChatLine[] = [];
    await pluginCommand.execute("provenance verify demo", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Record: present (demo@1.0.0)");
    expect(output).toContain("ID/version match: yes");
    expect(output).toContain("Signature: valid");
    expect(output).toContain("Manifest author: (none)");
    expect(output).toContain("Effective trust: user");
  });
});

describe("/plugin catalog commands (read-only index)", () => {
  let savedCwd: string;
  let savedConfigDir: string | undefined;
  let catalogWorkspace: string;
  let catalogConfigDir: string;
  let catalogSourceDir: string;
  let extraIndexPath: string;

  function writeFixturePlugin(dir: string, id: string, version: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "plugin.json"),
      JSON.stringify(
        {
          $schema: PLUGIN_SCHEMA_V2,
          id,
          name: "Widget",
          version,
          description: "Fixture widget plugin.",
          kind: ["tool"],
          engine: { entry: "index.js" },
          contributes: {
            tools: [
              {
                name: "widget_tool",
                description: "Fixture tool.",
                parameters: { type: "object", properties: {} },
                run: { exec: "node index.js" },
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(dir, "index.js"), "export const tool = () => 'widget';\n");
  }

  function writeCatalogIndex(plugins: unknown[]): void {
    fs.mkdirSync(path.join(catalogWorkspace, "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(catalogWorkspace, "plugins", "index.json"),
      JSON.stringify({ schema: CATALOG_SCHEMA, plugins }, null, 2),
    );
  }

  /** Sign the index body bytes, then publish it with the signature member embedded. */
  function writeSignedCatalogIndex(plugins: unknown[], keyId = "ops"): string {
    const body = JSON.stringify({ schema: CATALOG_SCHEMA, plugins }, null, 2);
    const signature = signCatalogText(body, catalogPrivatePem, keyId);
    const text = JSON.stringify({ ...JSON.parse(body), signature }, null, 2);
    fs.mkdirSync(path.join(catalogWorkspace, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(catalogWorkspace, "plugins", "index.json"), text, "utf-8");
    return text;
  }

  function catalogEntry(version: string): unknown {
    return {
      id: "widget",
      name: "Widget",
      version,
      description: "Fixture widget plugin.",
      tags: ["fixture", "widget"],
      source: { kind: "dir", path: catalogSourceDir },
    };
  }

  function installedLock(): any {
    const lockPath = path.join(catalogConfigDir, "plugins.lock.json");
    return JSON.parse(fs.readFileSync(lockPath, "utf-8"));
  }

  beforeEach(() => {
    savedCwd = process.cwd();
    savedConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    catalogWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-cli-"));
    catalogConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-config-"));
    process.env.SUPERAGENT_CONFIG_DIR = catalogConfigDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    catalogSourceDir = path.join(catalogWorkspace, "sources", "widget");
    writeFixturePlugin(catalogSourceDir, "widget", "1.0.0");
    writeCatalogIndex([catalogEntry("1.0.0")]);
    extraIndexPath = path.join(catalogWorkspace, "sources", "extra-index.json");
    fs.writeFileSync(extraIndexPath, JSON.stringify({ schema: CATALOG_SCHEMA, plugins: [] }, null, 2));
    process.chdir(catalogWorkspace);
    pluginHost.reload();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = savedConfigDir;
    clearModelConfigCache();
    _resetSecretStoreForTests();
    pluginHost.reload();
    fs.rmSync(catalogWorkspace, { recursive: true, force: true });
    fs.rmSync(catalogConfigDir, { recursive: true, force: true });
  });

  it("lists catalog sources, entries and read-only semantics", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(lines));
    const output = liveLine(lines);

    expect(output).toContain("Plugin catalog — 1 entry from 1 source");
    expect(output).toContain("Read-only index");
    expect(output).toContain("index.json");
    expect(output).toContain("widget@1.0.0");
    expect(output).toContain("/plugin search <query>");
    expect(output).toContain("Signature policy: if-signed");
    expect(output).toContain("signature unsigned");
    expect(output).toContain("read fresh");
  });

  it("verifies signed indexes and manages trusted catalog keys", async () => {
    const keyFile = path.join(catalogWorkspace, "catalog-public.pem");
    fs.writeFileSync(keyFile, catalogPublicPem, "utf-8");
    writeSignedCatalogIndex([catalogEntry("1.0.0")], "ops");

    const trustLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog trust ops "${keyFile}"`, context(trustLines));
    expect(liveLine(trustLines)).toContain('Trusted catalog key "ops"');
    const persisted = JSON.parse(fs.readFileSync(path.join(catalogConfigDir, "model-config.json"), "utf-8"));
    expect(persisted.plugins.catalog.trustedKeys.ops).toContain("BEGIN PUBLIC KEY");
    expect(persisted.plugins.catalog.trustedKeys.ops).not.toContain("PRIVATE KEY");

    const listLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(listLines));
    const list = liveLine(listLines);
    expect(list).toContain('signature valid (key "ops")');
    expect(list).toContain("Signature policy: if-signed");
    expect(list).toContain("widget@1.0.0");

    const verifyLines: ChatLine[] = [];
    await pluginCommand.execute("catalog verify", context(verifyLines));
    const verify = liveLine(verifyLines);
    expect(verify).toContain("Catalog signature check — policy if-signed");
    expect(verify).toContain('valid (key "ops") → accepted');
    expect(verify).toContain("Trusted keys (1): ops");

    // Dropping the key turns the same document into an unknown-key refusal.
    const untrustLines: ChatLine[] = [];
    await pluginCommand.execute("catalog untrust ops", context(untrustLines));
    expect(liveLine(untrustLines)).toContain('Removed trusted catalog key "ops"');
    const unknownLines: ChatLine[] = [];
    await pluginCommand.execute("catalog verify", context(unknownLines));
    expect(liveLine(unknownLines)).toContain('unknown key "ops"');
    expect(unknownLines.some((line) => line.type === "error")).toBe(true);

    // An inline base64 DER SPKI key is accepted as well.
    const inlineLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog trust ops ${catalogPublicDer}`, context(inlineLines));
    expect(liveLine(inlineLines)).toContain('Trusted catalog key "ops"');
    const acceptedLines: ChatLine[] = [];
    await pluginCommand.execute("catalog verify", context(acceptedLines));
    expect(liveLine(acceptedLines)).toContain('valid (key "ops") → accepted');
  });

  it("refuses unsigned or tampered indexes according to signaturePolicy", async () => {
    const acceptedLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(acceptedLines));
    expect(liveLine(acceptedLines)).toContain("widget@1.0.0");
    expect(liveLine(acceptedLines)).toContain("signature unsigned");

    setSignaturePolicy("require");
    const refusedLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(refusedLines));
    const refused = liveLine(refusedLines);
    expect(refused).toContain("Plugin catalog — 0 entries from 1 source");
    expect(refused).toContain("catalog_signature_unsigned");
    expect(refused).toContain("refused by signaturePolicy");
    expect(refused).not.toContain("widget@1.0.0");

    // A trusted signature satisfies "require".
    const keyFile = path.join(catalogWorkspace, "catalog-public.pem");
    fs.writeFileSync(keyFile, catalogPublicPem, "utf-8");
    writeSignedCatalogIndex([catalogEntry("1.0.0")], "ops");
    const trustLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog trust ops "${keyFile}"`, context(trustLines));
    const satisfiedLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(satisfiedLines));
    expect(liveLine(satisfiedLines)).toContain("Plugin catalog — 1 entry from 1 source");
    expect(liveLine(satisfiedLines)).toContain('signature valid (key "ops")');

    // Editing the signed bytes afterwards is refused again.
    const signed = fs.readFileSync(path.join(catalogWorkspace, "plugins", "index.json"), "utf-8");
    fs.writeFileSync(path.join(catalogWorkspace, "plugins", "index.json"), signed.replace("1.0.0", "9.9.9"));
    const tamperedLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(tamperedLines));
    const tampered = liveLine(tamperedLines);
    expect(tampered).toContain("Plugin catalog — 0 entries from 1 source");
    expect(tampered).toContain("catalog_signature_invalid");
    expect(tampered).toContain("signature invalid");
  });

  it("rejects unusable key material and reports catalog usage", async () => {
    const privateFile = path.join(catalogWorkspace, "catalog-private.pem");
    fs.writeFileSync(privateFile, catalogPrivatePem, "utf-8");
    const privateLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog trust ops "${privateFile}"`, context(privateLines));
    expect(privateLines.some((line) => line.type === "error")).toBe(true);
    expect(liveLine(privateLines)).toContain("Trusted key not added");

    const usageLines: ChatLine[] = [];
    await pluginCommand.execute("catalog trust", context(usageLines));
    expect(liveLine(usageLines)).toContain("Usage: /plugin catalog trust <keyId>");

    const untrustLines: ChatLine[] = [];
    await pluginCommand.execute("catalog untrust nope", context(untrustLines));
    expect(untrustLines.some((line) => line.type === "error")).toBe(true);
    expect(liveLine(untrustLines)).toContain('Catalog key "nope" is not trusted');
  });

  it("refreshes local sources and refuses unknown refresh targets", async () => {
    const localLines: ChatLine[] = [];
    await pluginCommand.execute("catalog refresh", context(localLines));
    const local = liveLine(localLines);
    expect(local).toContain("Catalog refreshed — 1 entry from 1 source");
    expect(local).toContain("local index read fresh (never cached)");
    expect(fs.existsSync(path.join(catalogConfigDir, "plugins.catalog-cache.json"))).toBe(false);

    const unknownLines: ChatLine[] = [];
    await pluginCommand.execute("catalog refresh plans/nope.json", context(unknownLines));
    expect(unknownLines.some((line) => line.type === "error")).toBe(true);
    expect(liveLine(unknownLines)).toContain("is not configured");
  });

  it("caches a remote source and refetches it on catalog refresh", async () => {
    let servedVersion = "1.0.0";
    const sockets = new Set<Socket>();
    const server = http.createServer((request, response) => {
      request.on("error", () => undefined);
      response.on("error", () => undefined);
      if ((request.url || "/") !== "/index.json") {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("not found");
        return;
      }
      const text = JSON.stringify({ schema: CATALOG_SCHEMA, plugins: [catalogEntry(servedVersion)] }, null, 2);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(text);
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/index.json`;

      const addLines: ChatLine[] = [];
      await pluginCommand.execute(`catalog add "${url}"`, context(addLines));
      expect(liveLine(addLines)).toContain("from 2 sources");

      const cachedList: ChatLine[] = [];
      await pluginCommand.execute("catalog", context(cachedList));
      const cached = liveLine(cachedList);
      expect(cached).toContain("from cache");
      expect(cached).toContain("signature unsigned");
      expect(fs.existsSync(path.join(catalogConfigDir, "plugins.catalog-cache.json"))).toBe(true);

      servedVersion = "1.1.0";
      writeFixturePlugin(catalogSourceDir, "widget", "1.1.0");
      const refreshLines: ChatLine[] = [];
      await pluginCommand.execute(`catalog refresh "${url}"`, context(refreshLines));
      const refreshed = liveLine(refreshLines);
      expect(refreshed).toContain("Catalog refreshed");
      expect(refreshed).toContain("refetched over the network and cached");

      const searchLines: ChatLine[] = [];
      await pluginCommand.execute("search widget", context(searchLines));
      expect(liveLine(searchLines)).toContain("widget@1.1.0");
    } finally {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
      }
      sockets.clear();
      try {
        (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        // Older runtimes lack closeAllConnections.
      }
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  });

  it("searches entries and reflects the installed version", async () => {
    const notInstalledLines: ChatLine[] = [];
    await pluginCommand.execute("search widget", context(notInstalledLines));
    const notInstalled = liveLine(notInstalledLines);
    expect(notInstalled).toContain('1 match for "widget"');
    expect(notInstalled).toContain("widget@1.0.0");
    expect(notInstalled).toContain("(not installed)");

    const installLines: ChatLine[] = [];
    await pluginCommand.execute("install widget", context(installLines));
    expect(liveLine(installLines)).toContain('Installed plugin "widget" v1.0.0 (user)');

    const installedLines: ChatLine[] = [];
    await pluginCommand.execute("search widget", context(installedLines));
    expect(liveLine(installedLines)).toContain("(installed)");

    const emptyLines: ChatLine[] = [];
    await pluginCommand.execute("search zzz-nothing", context(emptyLines));
    expect(liveLine(emptyLines)).toContain('No catalog entry matches "zzz-nothing"');
  });

  it("shows one catalog entry: version, tags, source, minEngine and install state", async () => {
    const beforeLines: ChatLine[] = [];
    await pluginCommand.execute("show widget", context(beforeLines));
    const before = liveLine(beforeLines);
    expect(before).toContain("Plugin: widget@1.0.0 (Widget)");
    expect(before).toContain("Description: Fixture widget plugin.");
    expect(before).toContain("Tags: fixture, widget");
    expect(before).toContain("Source: dir ");
    expect(before).toContain("Min engine: (none)");
    expect(before).toContain("Installed: no (not installed)");
    expect(before).toContain("installing never grants trust");

    await pluginCommand.execute("install widget", context([]));

    const afterLines: ChatLine[] = [];
    await pluginCommand.execute("show widget", context(afterLines));
    expect(liveLine(afterLines)).toContain("Installed: 1.0.0 (user, up to date)");

    const missingLines: ChatLine[] = [];
    await pluginCommand.execute("show does-not-exist", context(missingLines));
    expect(missingLines.some((line) => line.type === "error")).toBe(true);
    expect(liveLine(missingLines)).toContain('Catalog entry "does-not-exist" not found');

    const usageLines: ChatLine[] = [];
    await pluginCommand.execute("show", context(usageLines));
    expect(liveLine(usageLines)).toContain("Usage: /plugin show <id>");
  });

  it("installs a catalog entry and records it in the isolated config dir", async () => {
    const lines: ChatLine[] = [];
    await pluginCommand.execute("install widget", context(lines));
    const output = liveLine(lines);

    expect(output).toContain('Installed plugin "widget" v1.0.0 (user) from the catalog');
    expect(output).toContain("Digest: sha256:");
    expect(output).toContain("Catalog: widget@1.0.0 (dir ");
    expect(output).toContain("Installing never grants trust");
    expect(output).toContain("/plugin trust widget user");

    const installedDir = path.join(catalogConfigDir, "plugins", "widget");
    expect(fs.existsSync(path.join(installedDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "index.js"))).toBe(true);
    const lock = installedLock();
    expect(lock.plugins.widget.version).toBe("1.0.0");
    expect(lock.plugins.widget.scope).toBe("user");
    expect(lock.plugins.widget.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // A second install without --force is refused (the bundle is recorded).
    const againLines: ChatLine[] = [];
    await pluginCommand.execute("install widget", context(againLines));
    expect(liveLine(againLines)).toContain("Install failed:");

    const forcedLines: ChatLine[] = [];
    await pluginCommand.execute("install widget --force", context(forcedLines));
    expect(liveLine(forcedLines)).toContain('Installed plugin "widget" v1.0.0');

    const unknownLines: ChatLine[] = [];
    await pluginCommand.execute("install nope", context(unknownLines));
    expect(liveLine(unknownLines)).toContain('Catalog entry "nope" not found');

    const usageLines: ChatLine[] = [];
    await pluginCommand.execute("install", context(usageLines));
    expect(liveLine(usageLines)).toContain("Usage: /plugin install <id>");
  });

  it("updates an installed bundle when the catalog version bumps", async () => {
    await pluginCommand.execute("install widget", context([]));
    expect(installedLock().plugins.widget.version).toBe("1.0.0");

    writeFixturePlugin(catalogSourceDir, "widget", "1.1.0");
    writeCatalogIndex([catalogEntry("1.1.0")]);

    const bumpLines: ChatLine[] = [];
    await pluginCommand.execute("update --all", context(bumpLines));
    const bumped = liveLine(bumpLines);
    expect(bumped).toContain("Catalog update — 1 checked: 1 updated, 0 up to date, 0 not in catalog");
    expect(bumped).toContain("widget: 1.0.0 → 1.1.0 (user)");
    expect(installedLock().plugins.widget.version).toBe("1.1.0");

    const upToDateLines: ChatLine[] = [];
    await pluginCommand.execute("update --all", context(upToDateLines));
    expect(liveLine(upToDateLines)).toContain("Catalog update — 1 checked: 0 updated, 1 up to date");
    expect(liveLine(upToDateLines)).toContain("widget@1.1.0");

    const singleLines: ChatLine[] = [];
    await pluginCommand.execute("update widget", context(singleLines));
    expect(liveLine(singleLines)).toContain("0 updated, 1 up to date");
  });

  it("reports updated entries missing from the catalog and unknown ids", async () => {
    await pluginCommand.execute("install widget", context([]));
    writeCatalogIndex([]);

    const lines: ChatLine[] = [];
    await pluginCommand.execute("update --all", context(lines));
    const output = liveLine(lines);
    expect(output).toContain("0 updated, 0 up to date, 1 not in catalog");
    expect(output).toContain("Not in catalog (skipped):");
    expect(output).toContain("widget@1.0.0");

    const unknownLines: ChatLine[] = [];
    await pluginCommand.execute("update nope", context(unknownLines));
    expect(unknownLines.some((line) => line.type === "error")).toBe(true);
    expect(liveLine(unknownLines)).toContain('Plugin "nope" is not installed');

    // Nothing installed at all -> a clear next step instead of an empty report.
    fs.rmSync(path.join(catalogConfigDir, "plugins.lock.json"), { force: true });
    fs.rmSync(path.join(catalogConfigDir, "plugins"), { recursive: true, force: true });
    const emptyLines: ChatLine[] = [];
    await pluginCommand.execute("update", context(emptyLines));
    expect(liveLine(emptyLines)).toContain("No installed plugin bundles to update");
  });

  it("persists catalog add/remove across sources", async () => {
    const addLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog add "${extraIndexPath}"`, context(addLines));
    const added = liveLine(addLines);
    expect(added).toContain('Added catalog source "');
    // Adding one source must keep the workspace default, not replace it.
    expect(added).toContain("from 2 sources");

    const persisted = JSON.parse(fs.readFileSync(path.join(catalogConfigDir, "model-config.json"), "utf-8"));
    expect(persisted.plugins.catalog.sources).toContain(extraIndexPath);
    expect(persisted.plugins.catalog.sources).toContain(path.join("plugins", "index.json"));

    const listLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(listLines));
    expect(liveLine(listLines)).toContain("extra-index.json");

    const duplicateLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog add "${extraIndexPath}"`, context(duplicateLines));
    expect(liveLine(duplicateLines)).toContain("Catalog source not added:");

    const removeLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog remove "${extraIndexPath}"`, context(removeLines));
    expect(liveLine(removeLines)).toContain('Removed catalog source "');
    const cleared = JSON.parse(fs.readFileSync(path.join(catalogConfigDir, "model-config.json"), "utf-8"));
    // The workspace default survives the removal of an added source.
    expect(cleared.plugins?.catalog?.sources).toEqual([path.join("plugins", "index.json")]);

    // With no configured source the workspace default index is used again.
    const defaultLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(defaultLines));
    expect(liveLine(defaultLines)).toContain("index.json");

    const missingRemoveLines: ChatLine[] = [];
    await pluginCommand.execute(`catalog remove "${extraIndexPath}"`, context(missingRemoveLines));
    expect(liveLine(missingRemoveLines)).toContain("is not configured");

    const usageLines: ChatLine[] = [];
    await pluginCommand.execute("catalog frobnicate", context(usageLines));
    expect(liveLine(usageLines)).toContain("Usage: /plugin catalog");
  });

  it("exposes no publish, login or upload command (read-only catalog)", async () => {
    for (const subcommand of ["publish", "login", "upload"]) {
      const lines: ChatLine[] = [];
      await pluginCommand.execute(subcommand, context(lines));
      expect(lines.some((line) => line.type === "error")).toBe(true);
      expect(liveLine(lines)).toContain("Usage:");
    }
  });
});
