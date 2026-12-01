import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrateAllPlugins, migratePlugin } from "../../src/core/plugins/migrate.js";
import { pluginHost } from "../../src/core/plugins/host.js";

let originalCwd: string;
let tempDir: string;

function writeLegacy(dirName: string): void {
  const dir = path.join(tempDir, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "hook.json"),
    JSON.stringify({
      name: `${dirName.replace(/-/g, "_")}_tool`,
      description: "Legacy fixture tool.",
      parameters: { type: "object", properties: {} },
      command: "node index.js",
      slash_commands: [{ name: "legacy-cmd", aliases: ["lc"], description: "Legacy command.", command: "node index.js --cmd" }],
      event_hooks: [{ event: "pre_tool", command: "node index.js --pre" }],
    }),
  );
  fs.writeFileSync(path.join(dir, "index.js"), "console.log('ok');\n");
}

describe("legacy manifest migration (M3)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-migrate-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    pluginHost.reload();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      // Best-effort cleanup on Windows.
    }
  });

  it("converts hook.json into plugin.json and keeps a backup", () => {
    writeLegacy("legacy-demo");
    pluginHost.reload();
    expect(pluginHost.getLoadedToolNames()).toContain("legacy_demo_tool");

    const result = migratePlugin("legacy-demo");
    expect(result.ok).toBe(true);

    const dir = path.join(tempDir, "plugins", "legacy-demo");
    expect(fs.existsSync(path.join(dir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "hook.json.bak"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "hook.json"))).toBe(false);

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf-8"));
    expect(manifest.$schema).toBe("superagent.plugin/2");
    expect(manifest.contributes.tools[0].name).toBe("legacy_demo_tool");
    expect(manifest.contributes.commands[0].name).toBe("legacy-cmd");
    expect(manifest.contributes.events[0].event).toBe("pre_tool");

    // The migrated plugin keeps contributing the same tool.
    pluginHost.reload();
    expect(pluginHost.getLoadedToolNames()).toContain("legacy_demo_tool");
  });

  it("refuses to migrate a plugin that already has plugin.json", () => {
    writeLegacy("already-v2");
    const dir = path.join(tempDir, "plugins", "already-v2");
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ $schema: "superagent.plugin/2", id: "already-v2" }));

    const result = migratePlugin("already-v2");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("already exists");
  });

  it("migrates every legacy plugin in one pass", () => {
    writeLegacy("legacy-one");
    writeLegacy("legacy-two");

    const results = migrateAllPlugins();
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it("rejects ids outside the slug pattern", () => {
    const result = migratePlugin("Bad Id!");
    expect(result.ok).toBe(false);
  });
});
