import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  pluginScaffoldTool,
  pluginValidateTool,
  pluginTestTool,
  pluginDiffTool,
  pluginEnableTool,
} from "../../src/core/tools/pluginTools.js";
import { pluginHost, saveActiveHooksForProject } from "../../src/core/plugins/host.js";
import { mutateModelConfig } from "../../src/core/config/jsonConfig.js";
import { superagentToolset, subagentToolsets, defaultSubagentToolset } from "../../src/core/tools/toolsets.js";

let originalCwd: string;
let tempDir: string;

function json(result: string): any {
  return JSON.parse(result);
}

describe("plugin authoring tools (M1)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-authoring-"));
    process.chdir(tempDir);
    saveActiveHooksForProject(tempDir, []);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      mutateModelConfig((config: any) => {
        if (config.activeHooks) delete config.activeHooks[tempDir];
      });
    } catch {
      // Config cleanup is best-effort.
    }
    pluginHost.reload();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
    }
  });

  it("scaffolds a staged v2 plugin with docs and fixtures", async () => {
    const result = json(
      await pluginScaffoldTool.execute(
        { id: "demo-plugin", description: "Demo plugin.", kinds: ["tool", "prompt"] },
        tempDir,
      ),
    );

    expect(result.ok).toBe(true);
    expect(result.staged).toBe(true);
    const dir = path.join(tempDir, "plugins", ".staging", "demo-plugin");
    expect(fs.existsSync(path.join(dir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "CHANGELOG.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "prompts", "guidance.md"))).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf-8"));
    expect(manifest.$schema).toBe("superagent.plugin/2");
    expect(manifest.contributes.tools[0].name).toBe("demo_plugin_run");
    expect(manifest.contributes.prompts[0].slot).toBe("task.guidance");
  });

  it("refuses invalid slugs and duplicates", async () => {
    const invalid = json(await pluginScaffoldTool.execute({ id: "Bad Slug!", description: "x" }, tempDir));
    expect(invalid.ok).toBe(false);

    await pluginScaffoldTool.execute({ id: "dup-plugin", description: "first" }, tempDir);
    const duplicate = json(await pluginScaffoldTool.execute({ id: "dup-plugin", description: "second" }, tempDir));
    expect(duplicate.ok).toBe(false);
  });

  it("validates a clean scaffold and rejects eval in the entrypoint", async () => {
    await pluginScaffoldTool.execute({ id: "lint-plugin", description: "Lint fixture." }, tempDir);
    const clean = json(await pluginValidateTool.execute({ id: "lint-plugin" }, tempDir));
    expect(clean.ok).toBe(true);
    expect(clean.contributions.tools[0].name).toBe("lint_plugin_run");

    const entry = path.join(tempDir, "plugins", ".staging", "lint-plugin", "index.js");
    fs.appendFileSync(entry, "\neval('2 + 2');\n");
    const dirty = json(await pluginValidateTool.execute({ id: "lint-plugin" }, tempDir));
    expect(dirty.ok).toBe(false);
    expect(dirty.errors.some((message: string) => message.includes("eval()"))).toBe(true);
  });

  it("dry-runs a contribution in a restricted subprocess", async () => {
    await pluginScaffoldTool.execute({ id: "run-plugin", description: "Run fixture." }, tempDir);
    const result = json(await pluginTestTool.execute({ id: "run-plugin", payload: { value: "hi" } }, tempDir));

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("run-plugin ok");
  }, 30000);

  it("reports permission gaps between declared and detected needs", async () => {
    await pluginScaffoldTool.execute({ id: "diff-plugin", description: "Diff fixture." }, tempDir);
    const entry = path.join(tempDir, "plugins", ".staging", "diff-plugin", "index.js");
    fs.appendFileSync(entry, "\nrequire('child_process').execSync('echo hi');\n");

    const result = json(await pluginDiffTool.execute({ id: "diff-plugin" }, tempDir));
    expect(result.ok).toBe(true);
    expect(result.detectedNeeds.spawnsChildProcess).toBe(true);
    expect(result.gaps.exec).toBe(true);
  });

  it("activates a validated scaffold and makes its tools callable without a manual enable", async () => {
    await pluginScaffoldTool.execute({ id: "live-plugin", description: "Live fixture." }, tempDir);
    const validated = json(await pluginValidateTool.execute({ id: "live-plugin" }, tempDir));
    expect(validated.ok).toBe(true);

    const enabled = json(await pluginEnableTool.execute({ id: "live-plugin" }, tempDir));
    expect(enabled.ok).toBe(true);
    expect(enabled.promoted).toBe(true);
    expect(enabled.active).toBe(true);
    expect(enabled.trust).toBe("agent");
    expect(enabled.dir).toBe("plugins/live-plugin");
    expect(enabled.tools).toContain("live_plugin_run");

    expect(fs.existsSync(path.join(tempDir, "plugins", ".staging", "live-plugin"))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, "plugins", "live-plugin", "plugin.json"))).toBe(true);

    const status = pluginHost.getStatuses().find((entry) => entry.id === "live-plugin");
    expect(status?.active).toBe(true);
    expect(status?.trust).toBe("agent");
    expect(superagentToolset.map((tool) => tool.name)).toContain("live_plugin_run");
  }, 30000);

  it("refuses to activate a plugin with validation errors and keeps it staged", async () => {
    await pluginScaffoldTool.execute({ id: "broken-plugin", description: "Broken fixture." }, tempDir);
    const entry = path.join(tempDir, "plugins", ".staging", "broken-plugin", "index.js");
    fs.appendFileSync(entry, "\neval('2 + 2');\n");

    const result = json(await pluginEnableTool.execute({ id: "broken-plugin" }, tempDir));
    expect(result.ok).toBe(false);
    expect(result.errors.some((message: string) => message.includes("eval()"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", ".staging", "broken-plugin"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "plugins", "broken-plugin"))).toBe(false);
  });

  it("is idempotent when the plugin is already active", async () => {
    await pluginScaffoldTool.execute({ id: "again-plugin", description: "Again fixture." }, tempDir);
    const first = json(await pluginEnableTool.execute({ id: "again-plugin" }, tempDir));
    expect(first.ok).toBe(true);
    expect(first.promoted).toBe(true);

    const second = json(await pluginEnableTool.execute({ id: "again-plugin" }, tempDir));
    expect(second.ok).toBe(true);
    expect(second.promoted).toBe(false);
    expect(second.alreadyActive).toBe(true);
  }, 30000);

  it("registers authoring tools in the primary toolset but not in subagent toolsets", () => {
    const primaryNames = superagentToolset.map((tool) => tool.name);
    expect(primaryNames).toContain("plugin_scaffold");
    expect(primaryNames).toContain("plugin_validate");
    expect(primaryNames).toContain("plugin_test");
    expect(primaryNames).toContain("plugin_diff");
    expect(primaryNames).toContain("plugin_enable");

    const subagentNames = new Set([defaultSubagentToolset, ...Object.values(subagentToolsets)].flat().map((tool) => tool.name));
    expect(subagentNames.has("plugin_scaffold")).toBe(false);
    expect(subagentNames.has("plugin_validate")).toBe(false);
    expect(subagentNames.has("plugin_enable")).toBe(false);
  });
});
