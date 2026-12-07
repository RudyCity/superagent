import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHost } from "../../src/core/plugins/host.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest } from "../../src/core/plugins/manifest.js";
import {
  hasRuntimeSurfaces,
  operatorTrustFindings,
  provenanceFindings,
  resolveTrustLevel,
  setTrustOverride,
} from "../../src/core/plugins/trust.js";
import {
  provenanceFilePath,
  readProvenance,
  recordAgentProvenance,
  verifyProvenance,
} from "../../src/core/plugins/pluginProvenance.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";
import { _resetSecretStoreForTests } from "../../src/core/config/secretStore.js";
import { pluginEnableTool, pluginScaffoldTool } from "../../src/core/tools/pluginTools.js";

let originalCwd: string;
let originalConfigDir: string | undefined;
let tempDir: string;
let configDir: string;

function json(result: string): any {
  return JSON.parse(result);
}

function writePlugin(
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
  root = "plugins",
): string {
  const dir = path.join(tempDir, root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify({ $schema: PLUGIN_SCHEMA_V2, ...manifest }, null, 2),
  );
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }
  return dir;
}

function baseToolManifest(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: `${id} fixture`,
    kind: ["tool"],
    contributes: {
      tools: [
        {
          name: `${id.replace(/-/g, "_")}_tool`,
          description: "Fixture tool.",
          parameters: { type: "object", properties: {} },
          run: { exec: "node index.js", timeoutMs: 5000 },
        },
      ],
    },
    ...overrides,
  };
}

function httpManifest(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: `${id} fixture`,
    kind: ["http"],
    contributes: {
      http: [
        {
          id: "hook",
          method: "POST",
          path: "hook",
          auth: "public",
          verify: "plugin",
          run: { import: "handle" },
        },
      ],
    },
    ...overrides,
  };
}

function statusFor(id: string) {
  return pluginHost.getStatuses().find((status) => status.id === id || status.dirName === id);
}

beforeEach(() => {
  originalCwd = process.cwd();
  originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-provenance-"));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-provenance-config-"));
  process.env.SUPERAGENT_CONFIG_DIR = configDir;
  clearModelConfigCache();
  _resetSecretStoreForTests();
  process.chdir(tempDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  pluginHost.dispose();
  if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
  clearModelConfigCache();
  _resetSecretStoreForTests();
  for (const dir of [tempDir, configDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      // Windows may briefly hold handles opened by the plugin host.
    }
  }
});

describe("signed agent provenance (HMAC-SHA256)", () => {
  it("records a verifiable marker when a plugin is scaffolded", async () => {
    const result = json(
      await pluginScaffoldTool.execute({ id: "prov-demo", description: "Provenance fixture." }, tempDir),
    );

    expect(result.ok).toBe(true);
    expect(result.author).toBe("agent");
    expect(result.files).toContain(".provenance.json");

    const dir = path.join(tempDir, "plugins", ".staging", "prov-demo");
    expect(provenanceFilePath(dir)).toBe(path.join(dir, ".provenance.json"));

    const record = readProvenance(dir);
    expect(record).toBeDefined();
    expect(record?.id).toBe("prov-demo");
    expect(record?.version).toBe("0.1.0");
    expect(record?.author).toBe("agent");
    expect(typeof record?.issuedAt).toBe("string");
    expect(record?.hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyProvenance(record, "prov-demo", "0.1.0")).toBe(true);
  });

  it("keeps agent trust after the manifest author field is removed", async () => {
    const scaffolded = json(
      await pluginScaffoldTool.execute({ id: "author-stripped", description: "Tamper fixture." }, tempDir),
    );
    expect(scaffolded.ok).toBe(true);

    const stagedManifestPath = path.join(tempDir, "plugins", ".staging", "author-stripped", "plugin.json");
    const manifest = JSON.parse(fs.readFileSync(stagedManifestPath, "utf-8"));
    delete manifest.author;
    fs.writeFileSync(stagedManifestPath, JSON.stringify(manifest, null, 2));

    const { manifest: parsed } = readPluginManifest(
      path.join(tempDir, "plugins", ".staging", "author-stripped"),
      "author-stripped",
    );
    expect(parsed?.author).toBeUndefined();
    expect(resolveTrustLevel({ staged: false, scope: "project", manifest: parsed! })).toBe("agent");
    expect(provenanceFindings(parsed!)).toEqual([]);

    const enabled = json(await pluginEnableTool.execute({ id: "author-stripped" }, tempDir));
    expect(enabled.ok).toBe(true);
    expect(enabled.trust).toBe("agent");

    const promotedDir = path.join(tempDir, "plugins", "author-stripped");
    expect(fs.existsSync(provenanceFilePath(promotedDir))).toBe(true);
    expect(verifyProvenance(readProvenance(promotedDir), "author-stripped", "0.1.0")).toBe(true);
    expect(statusFor("author-stripped")?.trust).toBe("agent");
  });

  it("verifies only the exact id and version it was issued for", () => {
    const dir = writePlugin("exact-match", baseToolManifest("exact-match"));
    const record = recordAgentProvenance(dir, { id: "exact-match", version: "1.0.0" });

    expect(verifyProvenance(record, "exact-match", "1.0.0")).toBe(true);
    expect(verifyProvenance(record, "exact-match", "1.0.1")).toBe(false);
    expect(verifyProvenance(record, "other-plugin", "1.0.0")).toBe(false);
    expect(verifyProvenance(undefined, "exact-match", "1.0.0")).toBe(false);
  });

  it("quarantines a plugin whose provenance HMAC was tampered with", () => {
    const dir = writePlugin("tampered-hmac", baseToolManifest("tampered-hmac"));
    expect(recordAgentProvenance(dir, { id: "tampered-hmac", version: "1.0.0" })).toBeDefined();

    const file = provenanceFilePath(dir);
    const record = JSON.parse(fs.readFileSync(file, "utf-8"));
    record.hmac = `${record.hmac[0] === "a" ? "b" : "a"}${record.hmac.slice(1)}`;
    fs.writeFileSync(file, JSON.stringify(record, null, 2));

    const { manifest } = readPluginManifest(dir, "tampered-hmac");
    expect(provenanceFindings(manifest!).map((issue) => issue.code)).toContain("provenance_invalid");

    pluginHost.reload();
    const status = statusFor("tampered-hmac");
    expect(status?.status).toBe("quarantined");
    expect(status?.issues.some((issue) => issue.code === "provenance_invalid")).toBe(true);
    expect(pluginHost.getLoadedToolNames()).not.toContain("tampered_hmac_tool");
  });

  it("quarantines a provenance record bound to a different plugin version", () => {
    const dir = writePlugin("version-drift", baseToolManifest("version-drift"));
    expect(recordAgentProvenance(dir, { id: "version-drift", version: "1.0.0" })).toBeDefined();

    const manifestPath = path.join(dir, "plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.version = "2.0.0";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const { manifest: parsed } = readPluginManifest(dir, "version-drift");
    const codes = provenanceFindings(parsed!).map((issue) => issue.code);
    expect(codes).toContain("provenance_mismatch");

    pluginHost.reload();
    const status = statusFor("version-drift");
    expect(status?.status).toBe("quarantined");
    expect(status?.issues.some((issue) => issue.code === "provenance_mismatch")).toBe(true);
  });

  it("rejects a record signed with a different master key", () => {
    const dir = writePlugin("rotated-key", baseToolManifest("rotated-key"));
    const record = recordAgentProvenance(dir, { id: "rotated-key", version: "1.0.0" });
    expect(verifyProvenance(record, "rotated-key", "1.0.0")).toBe(true);

    fs.writeFileSync(path.join(configDir, ".secret-key"), crypto.randomBytes(32).toString("base64"));
    fs.rmSync(path.join(configDir, ".secret-key.bak"), { force: true });
    _resetSecretStoreForTests();

    expect(verifyProvenance(record, "rotated-key", "1.0.0")).toBe(false);
    const { manifest } = readPluginManifest(dir, "rotated-key");
    expect(provenanceFindings(manifest!).map((issue) => issue.code)).toContain("provenance_invalid");
  });
});

describe("operator approval for project-scope runtime surfaces", () => {
  it("quarantines an unapproved project-scope plugin that contributes an http route", () => {
    writePlugin("http-unapproved", httpManifest("http-unapproved"));

    pluginHost.reload();
    const status = statusFor("http-unapproved");

    expect(status?.status).toBe("quarantined");
    expect(status?.trust).toBe("user");
    expect(status?.issues.some((issue) => issue.code === "operator_trust_required")).toBe(true);
    expect(status?.httpIds).toEqual([]);
    expect(pluginHost.getRuntimeStats().loaded).toBe(false);
  });

  it("loads the same plugin after an explicit operator trust override", () => {
    writePlugin("http-approved", httpManifest("http-approved"));
    setTrustOverride("http-approved", "user");

    pluginHost.reload();
    const status = statusFor("http-approved");

    expect(status?.status).toBe("loaded");
    expect(status?.trust).toBe("user");
    expect(status?.httpIds).toEqual(["hook"]);
    expect(status?.issues.some((issue) => issue.code === "operator_trust_required")).toBe(false);
  });

  it("does not gate a project-scope plugin that contributes only tools", () => {
    writePlugin("plain-tool", baseToolManifest("plain-tool"));

    pluginHost.reload();
    const status = statusFor("plain-tool");

    expect(status?.status).toBe("loaded");
    expect(status?.trust).toBe("user");
    expect(pluginHost.getLoadedToolNames()).toContain("plain_tool_tool");
  });

  it("detects in-process handlers and gates user/bundled scopes differently", () => {
    const rawTool = baseToolManifest("in-process");
    const toolRun = (rawTool.contributes as any).tools[0];
    const inProcess = { ...rawTool, tools: [{ ...toolRun, run: { import: "handle" } }] };
    expect(hasRuntimeSurfaces(inProcess as any)).toBe(true);

    const plain = baseToolManifest("plain");
    const plainNormalized = { ...plain, tools: (plain.contributes as any).tools };
    expect(hasRuntimeSurfaces(plainNormalized as any)).toBe(false);

    const rawHttp = httpManifest("scope-check");
    const http = { ...rawHttp, http: (rawHttp.contributes as any).http };
    expect(operatorTrustFindings({ scope: "user", manifest: http as any })).toEqual([]);
    expect(operatorTrustFindings({ scope: "bundled", manifest: http as any })).toEqual([]);
    const findings = operatorTrustFindings({ scope: "project", manifest: http as any });
    expect(findings.map((issue) => issue.code)).toEqual(["operator_trust_required"]);
  });

  it("refuses plugin_enable for an unapproved http plugin and keeps it staged", async () => {
    writePlugin("http-staged", httpManifest("http-staged"), {}, path.join("plugins", ".staging"));

    const result = json(await pluginEnableTool.execute({ id: "http-staged" }, tempDir));

    expect(result.ok).toBe(false);
    expect(result.errors.some((message: string) => message.includes("operator_trust_required"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", ".staging", "http-staged", "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", "http-staged"))).toBe(false);
  });

  it("activates the same staged plugin once the operator trust override exists", async () => {
    writePlugin("http-staged-approved", httpManifest("http-staged-approved"), {}, path.join("plugins", ".staging"));
    setTrustOverride("http-staged-approved", "user");

    const result = json(await pluginEnableTool.execute({ id: "http-staged-approved" }, tempDir));

    expect(result.ok).toBe(true);
    expect(result.trust).toBe("user");
    expect(fs.existsSync(path.join(tempDir, "plugins", "http-staged-approved", "plugin.json"))).toBe(true);
    expect(statusFor("http-staged-approved")?.httpIds).toEqual(["hook"]);
  });
});

describe("provenance gate on agent-driven activation", () => {
  it("enables a scaffolded plugin while its provenance record is present", async () => {
    const staged = json(
      await pluginScaffoldTool.execute({ id: "prov-present", description: "Gate fixture." }, tempDir),
    );
    expect(staged.ok).toBe(true);

    const stagedDir = path.join(tempDir, "plugins", ".staging", "prov-present");
    expect(fs.existsSync(provenanceFilePath(stagedDir))).toBe(true);

    const enabled = json(await pluginEnableTool.execute({ id: "prov-present" }, tempDir));

    expect(enabled.ok).toBe(true);
    expect(enabled.promoted).toBe(true);
    expect(enabled.trust).toBe("agent");
    expect(fs.existsSync(path.join(tempDir, "plugins", "prov-present", "plugin.json"))).toBe(true);
  });

  it("refuses plugin_enable when the provenance record was deleted and no override exists", async () => {
    const staged = json(
      await pluginScaffoldTool.execute({ id: "prov-deleted", description: "Gate fixture." }, tempDir),
    );
    expect(staged.ok).toBe(true);

    const stagedDir = path.join(tempDir, "plugins", ".staging", "prov-deleted");
    fs.rmSync(provenanceFilePath(stagedDir), { force: true });

    const result = json(await pluginEnableTool.execute({ id: "prov-deleted" }, tempDir));

    expect(result.ok).toBe(false);
    expect(result.id).toBe("prov-deleted");
    expect(result.error).toBe("plugin provenance is required before activation");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("provenance_required:");
    expect(result.errors[0]).toContain("plugins.trust.prov-deleted");

    // The refusal must not promote the staged folder nor activate anything.
    expect(fs.existsSync(path.join(stagedDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", "prov-deleted"))).toBe(false);
    expect(pluginHost.getLoadedToolNames()).not.toContain("prov_deleted_run");
  });

  it("enables the same staged plugin once the operator grants a trust override", async () => {
    const staged = json(
      await pluginScaffoldTool.execute({ id: "prov-override", description: "Gate fixture." }, tempDir),
    );
    expect(staged.ok).toBe(true);

    const stagedDir = path.join(tempDir, "plugins", ".staging", "prov-override");
    fs.rmSync(provenanceFilePath(stagedDir), { force: true });
    setTrustOverride("prov-override", "user");

    const result = json(await pluginEnableTool.execute({ id: "prov-override" }, tempDir));

    expect(result.ok).toBe(true);
    expect(result.promoted).toBe(true);
    expect(result.trust).toBe("user");
    expect(fs.existsSync(path.join(tempDir, "plugins", "prov-override", "plugin.json"))).toBe(true);
  });
});
