import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activeDirNames,
  promoteStagedPlugin,
  setPluginActive,
  tailPluginLog,
} from "../../src/core/plugins/lifecycle.js";
import { pluginHost, saveActiveHooksForProject } from "../../src/core/plugins/host.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";

let originalCwd: string;
let tempDir: string;

function writeStaged(id: string, overrides: Record<string, unknown> = {}): string {
  const dir = path.join(tempDir, "plugins", ".staging", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_V2,
      id,
      name: id,
      version: "1.0.0",
      description: `${id} fixture`,
      kind: ["tool"],
      author: "agent",
      contributes: {
        tools: [
          {
            name: `${id.replace(/-/g, "_")}_tool`,
            description: "Fixture.",
            parameters: { type: "object", properties: {} },
            run: { exec: "node index.js" },
          },
        ],
      },
      ...overrides,
    }),
  );
  return dir;
}

describe("plugin lifecycle helpers (M4)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-lifecycle-"));
    process.chdir(tempDir);
    saveActiveHooksForProject(tempDir, []);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      // Windows may hold the temp folder briefly.
    }
  });

  it("promotes a staged plugin into plugins/ and loads it", () => {
    writeStaged("staged-one");
    pluginHost.reload();
    expect(pluginHost.getStatuses().map((status) => status.id)).not.toContain("staged-one");
    expect(pluginHost.getStagedStatuses().map((status) => status.id)).toContain("staged-one");

    const result = promoteStagedPlugin("staged-one");
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", "staged-one", "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", ".staging", "staged-one"))).toBe(false);
    expect(pluginHost.getStatuses().map((status) => status.id)).toContain("staged-one");

    // The exact active list is empty in this fixture, so the promoted plugin is
    // inactive until it is explicitly enabled.
    expect(pluginHost.getLoadedToolNames()).not.toContain("staged_one_tool");
    setPluginActive(tempDir, "staged-one", true);
    expect(pluginHost.getLoadedToolNames()).toContain("staged_one_tool");
  });

  it("refuses promotion when the target folder already exists", () => {
    writeStaged("collide");
    fs.mkdirSync(path.join(tempDir, "plugins", "collide"), { recursive: true });

    const result = promoteStagedPlugin("collide");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("already exists");
  });

  it("enables and disables a plugin in the persisted active list", () => {
    writeStaged("toggle");
    promoteStagedPlugin("toggle");

    const enabled = setPluginActive(tempDir, "toggle", true);
    expect(enabled.active).toContain("toggle");
    expect(activeDirNames(tempDir)).toContain("toggle");

    const disabled = setPluginActive(tempDir, "toggle", false);
    expect(disabled.active).not.toContain("toggle");
  });

  it("tails the log and narrows to a matching plugin", () => {
    const logDir = path.join(tempDir, "plugins");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "hooks.log"),
      [
        "[TOOL: alpha_tool] [PLUGIN: alpha] [STATUS: SUCCESS]",
        "alpha output",
        "--------------------------------------------------------------------------------",
        "[TOOL: beta_tool] [PLUGIN: beta] [STATUS: SUCCESS]",
        "beta output",
        "--------------------------------------------------------------------------------",
        "",
      ].join("\n"),
    );

    const alpha = tailPluginLog("alpha", 20);
    expect(alpha.matched).toBe(true);
    expect(alpha.lines.join("\n")).toContain("alpha output");
    expect(alpha.lines.join("\n")).not.toContain("beta output");

    const unknown = tailPluginLog("gamma", 20);
    expect(unknown.matched).toBe(false);
    expect(unknown.lines.length).toBeGreaterThan(0);
  });
});
