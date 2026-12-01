import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_SCHEMA_V2, readPluginManifest, satisfiesEngine } from "../../src/core/plugins/manifest.js";

let tempDir: string;

function writePlugin(dirName: string, manifest: unknown, fileName = "plugin.json"): string {
  const dir = path.join(tempDir, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify(manifest, null, 2));
  return dir;
}

function v2Manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $schema: PLUGIN_SCHEMA_V2,
    id: "wp-cli",
    name: "WP-CLI",
    version: "1.2.0",
    description: "Run WP-CLI commands.",
    kind: ["tool"],
    contributes: {
      tools: [
        {
          name: "wp_run",
          description: "Execute a WP-CLI command.",
          parameters: { type: "object", properties: { command: { type: "string" } } },
          run: { exec: "node index.js" },
        },
      ],
    },
    ...overrides,
  };
}

describe("plugin manifest (M0)", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-manifest-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("parses a v2 manifest and applies safe contribution defaults", () => {
    const dir = writePlugin("wp-cli", v2Manifest());
    const { manifest, issues } = readPluginManifest(dir, "wp-cli");

    expect(manifest).toBeDefined();
    expect(issues.filter((issue) => issue.severity === "error")).toHaveLength(0);
    expect(manifest!.legacy).toBe(false);
    expect(manifest!.id).toBe("wp-cli");
    expect(manifest!.tools).toHaveLength(1);
    expect(manifest!.tools[0].tier).toBe("primary");
    expect(manifest!.tools[0].risk).toBe("read");
    expect(manifest!.tools[0].toolsets).toEqual([]);
    expect(manifest!.tools[0].run.timeoutMs).toBe(600_000);
    expect(manifest!.kind).toEqual(["tool"]);
  });

  it("adapts a legacy hook.json into the same contribution model", () => {
    const dir = writePlugin(
      "legacy",
      {
        name: "legacy_tool",
        description: "Legacy hook tool",
        parameters: { type: "object", properties: { value: { type: "string" } } },
        command: "bun index.js",
        slash_commands: [{ name: "legacy-cmd", aliases: ["lc"], command: "bun index.js --cmd" }],
        event_hooks: [{ event: "pre_tool", command: "bun index.js --pre" }],
      },
      "hook.json",
    );

    const { manifest, issues } = readPluginManifest(dir, "legacy");
    expect(issues.filter((issue) => issue.severity === "error")).toHaveLength(0);
    expect(manifest!.legacy).toBe(true);
    expect(manifest!.id).toBe("legacy");

    expect(manifest!.tools).toHaveLength(1);
    expect(manifest!.tools[0].name).toBe("legacy_tool");
    expect(manifest!.tools[0].run.exec).toBe("bun index.js");
    expect(manifest!.tools[0].tier).toBe("primary");
    expect(manifest!.commands[0].name).toBe("legacy-cmd");
    expect(manifest!.commands[0].aliases).toEqual(["lc"]);
    expect(manifest!.events[0].event).toBe("pre_tool");
    expect(manifest!.kind).toEqual(["tool", "command", "event"]);
  });

  it("rejects a legacy hook.json without a description", () => {
    const dir = writePlugin("broken", { name: "broken_tool", command: "bun index.js" }, "hook.json");
    const { manifest, issues } = readPluginManifest(dir, "broken");
    expect(manifest).toBeDefined();
    expect(issues.some((issue) => issue.code === "legacy_missing_description")).toBe(true);
  });

  it("reports invalid ids and refuses a kind that contributes nothing", () => {
    const dir = writePlugin(
      "bad",
      v2Manifest({ id: "Bad_ID", contributes: { tools: [] }, kind: ["tool", "prompt"] }),
    );
    const { issues } = readPluginManifest(dir, "bad");
    const codes = issues.map((issue) => issue.code);
    expect(codes).toContain("id_invalid");
    expect(codes).toContain("kind_mismatch");
  });

  it("parses prompt contributions with slot, priority and budget", () => {
    const dir = writePlugin(
      "prompt-plugin",
      v2Manifest({
        kind: ["prompt"],
        contributes: {
          prompts: [
            {
              id: "wp.guidance",
              slot: "task.guidance",
              when: { regex: "wordpress" },
              path: "prompts/guidance.md",
              priority: 50,
              budgetTokens: 600,
            },
          ],
        },
      }),
    );
    const { manifest } = readPluginManifest(dir, "prompt-plugin");
    expect(manifest!.legacy).toBe(false);
    expect(manifest!.prompts[0]).toMatchObject({
      id: "wp.guidance",
      slot: "task.guidance",
      priority: 50,
      budgetTokens: 600,
    });
  });

  it("compares engine ranges against the running version", () => {
    expect(satisfiesEngine(undefined, "1.14.158")).toBe(true);
    expect(satisfiesEngine(">=1.0.0", "1.14.158")).toBe(true);
    expect(satisfiesEngine(">=2.0.0", "1.14.158")).toBe(false);
    expect(satisfiesEngine("^1.2.3", "1.14.158")).toBeNull();
  });
});
