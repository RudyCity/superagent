import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHost } from "../../src/core/plugins/host.js";
import { disposePluginModules, resetPluginModules } from "../../src/core/plugins/inProcess.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";
import { setTrustOverride } from "../../src/core/plugins/trust.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";

let originalCwd: string;
let tempDir: string;
let previousConfigDir: string | undefined;

function writeInProcessPlugin(id: string, handler: string): string {
  const dir = path.join(tempDir, "plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id,
        name: id,
        version: "1.0.0",
        description: "In-process fixture.",
        kind: ["tool"],
        engine: { superagent: ">=1.0.0", runtime: "bun", entry: "index.mjs" },
        permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
        contributes: {
          tools: [
            {
              name: `${id.replace(/-/g, "_")}_import_tool`,
              description: "In-process fixture tool.",
              parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
              run: { import: "handle", timeoutMs: 5000 },
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, "index.mjs"),
    [
      "export function activate(ctx) { globalThis.__pluginActivateCount = (globalThis.__pluginActivateCount || 0) + 1; ctx.log('info', 'activated'); }",
      `export function handle(envelope) { return ${handler}; }`,
      "export function dispose() { globalThis.__pluginDisposeCount = (globalThis.__pluginDisposeCount || 0) + 1; }",
      "",
    ].join("\n"),
    "utf-8",
  );
  return dir;
}

describe("in-process plugin handlers", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-import-"));
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempDir, "config");
    clearModelConfigCache();
    // In-process handlers on a project plugin require explicit operator trust.
    setTrustOverride("import-plugin", "user");
    setTrustOverride("dispose-plugin", "user");
    process.chdir(tempDir);
    (globalThis as any).__pluginActivateCount = 0;
    (globalThis as any).__pluginDisposeCount = 0;
    resetPluginModules();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    await disposePluginModules();
    fs.rmSync(tempDir, { recursive: true, force: true });
    pluginHost.reload();
  });

  it("loads a plugin module, activates once and runs its tool", async () => {
    writeInProcessPlugin("import-plugin", "`import:${envelope.args.value}:${envelope.api}`");
    pluginHost.reload();

    const entry = pluginHost.getToolEntries().find((candidate) => candidate.tool.name === "import_plugin_import_tool");
    expect(entry).toBeDefined();
    expect(pluginHost.getRuntimeStats().tools).toBe(1);

    const first = await entry!.tool.execute({ value: "one" }, tempDir);
    expect(first).toBe("import:one:1");

    const second = await entry!.tool.execute({ value: "two" }, tempDir);
    expect(second).toBe("import:two:1");

    const tool = (globalThis as any).__pluginActivateCount;
    expect(tool).toBe(1);
  });

  it("disposes loaded modules when the host reloads", async () => {
    writeInProcessPlugin("dispose-plugin", "`ok`");
    pluginHost.reload();
    const entry = pluginHost.getToolEntries().find((candidate) => candidate.tool.name === "dispose_plugin_import_tool");
    expect(entry).toBeDefined();
    await entry!.tool.execute({ value: "x" }, tempDir);
    expect((globalThis as any).__pluginDisposeCount).toBe(0);

    pluginHost.reload();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((globalThis as any).__pluginDisposeCount).toBeGreaterThanOrEqual(1);
  });

  it("quarantines in-process handlers from agent-authored plugins", () => {
    const dir = writeInProcessPlugin("agent-import", "`nope`");
    const manifestPath = path.join(dir, "plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.author = "agent";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    pluginHost.reload();

    const status = pluginHost.getStatuses().find((candidate) => candidate.id === "agent-import");
    expect(status?.status).toBe("quarantined");
    expect(status?.issues.some((issue) => issue.code === "trust_policy")).toBe(true);
  });
});
