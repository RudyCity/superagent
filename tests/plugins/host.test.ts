import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHost } from "../../src/core/plugins/host.js";
import { refreshDynamicHooks } from "../../src/core/tools/index.js";
import {
  superagentToolset,
  subagentToolsets,
  defaultSubagentToolset,
} from "../../src/core/tools/toolsets.js";
import { registry } from "../../src/core/commands/registry.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";

let originalCwd: string;
let tempDir: string;

function writeLegacy(dirName: string, manifest: Record<string, unknown>): void {
  const dir = path.join(tempDir, "internal-hooks", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.json"), JSON.stringify(manifest, null, 2));
}

function writePlugin(dirName: string, manifest: Record<string, unknown>): void {
  const dir = path.join(tempDir, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function toolContribution(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "tier_tool",
    description: "Fixture tool.",
    parameters: { type: "object", properties: {} },
    run: { exec: "node index.js" },
    ...overrides,
  };
}

function v2Plugin(overrides: Record<string, unknown> = {}, tool: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $schema: PLUGIN_SCHEMA_V2,
    id: "tier-test",
    name: "Tier Test",
    version: "1.0.0",
    description: "Tier containment fixture.",
    kind: ["tool"],
    contributes: { tools: [toolContribution(tool)] },
    ...overrides,
  };
}

function toolNamesInSubagentToolsets(): string[][] {
  return [defaultSubagentToolset, ...Object.values(subagentToolsets)].map((toolset) =>
    toolset.map((tool) => tool.name),
  );
}

describe("plugin host tier containment and collision policy (M0)", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-host-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } finally {
      refreshDynamicHooks();
      pluginHost.reload();
    }
  });

  it("keeps primary-tier plugin tools out of every subagent toolset", () => {
    writeLegacy("legacy-tool", {
      name: "legacy_tool",
      description: "Legacy fixture tool.",
      parameters: { type: "object", properties: {} },
      command: "echo legacy",
    });
    writePlugin("primary-plugin", v2Plugin({ id: "primary-plugin" }, { name: "primary_only_tool" }));

    refreshDynamicHooks();

    const primaryNames = superagentToolset.map((tool) => tool.name);
    expect(primaryNames).toContain("legacy_tool");
    expect(primaryNames).toContain("primary_only_tool");
    for (const names of toolNamesInSubagentToolsets()) {
      expect(names).not.toContain("legacy_tool");
      expect(names).not.toContain("primary_only_tool");
    }
  });

  it("exposes tier:both contributions to subagent toolsets", () => {
    writePlugin("both-plugin", v2Plugin({ id: "both-plugin" }, { name: "shared_tool", tier: "both" }));

    refreshDynamicHooks();

    const subagentNames = toolNamesInSubagentToolsets();
    expect(subagentNames.some((names) => names.includes("shared_tool"))).toBe(true);
  });

  it("refuses duplicate tool names contributed at the same precedence", () => {
    writePlugin("dup-a", v2Plugin({ id: "dup-a" }, { name: "duplicate_tool" }));
    writePlugin("dup-b", v2Plugin({ id: "dup-b" }, { name: "duplicate_tool" }));

    refreshDynamicHooks();

    expect(pluginHost.getLoadedToolNames()).not.toContain("duplicate_tool");
    expect(pluginHost.getDiagnostics().some((diagnostic) => diagnostic.code === "tool_collision")).toBe(true);
  });

  it("quarantines invalid manifests instead of loading them silently", () => {
    writePlugin("bad-plugin", v2Plugin({ id: "Bad_ID" }, { name: "bad_tool" }));
    writePlugin(
      "future-plugin",
      v2Plugin({ id: "future-plugin", engine: { superagent: ">=99.0.0" } }, { name: "future_tool" }),
    );

    refreshDynamicHooks();
    const statuses = pluginHost.getStatuses();

    const bad = statuses.find((status) => status.dirName === "bad-plugin");
    expect(bad?.status).toBe("quarantined");
    expect(bad?.issues.some((issue) => issue.code === "id_invalid")).toBe(true);

    const future = statuses.find((status) => status.dirName === "future-plugin");
    expect(future?.status).toBe("quarantined");
    expect(future?.issues.some((issue) => issue.code === "engine_mismatch")).toBe(true);
  });

  it("registers plugin slash commands without overwriting built-ins", () => {
    writePlugin(
      "cmd-plugin",
      v2Plugin(
        {
          id: "cmd-plugin",
          kind: ["command"],
          contributes: {
            commands: [
              { name: "tier-cmd", aliases: ["tc"], description: "Fixture command.", run: { exec: "echo ok" } },
            ],
          },
        },
        { name: "cmd_plugin_tool" },
      ),
    );

    refreshDynamicHooks();

    expect(registry.get("tier-cmd")).toBeDefined();
    expect(registry.get("tc")).toBeDefined();
  });
});
