import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginCommand } from "../src/core/commands/pluginCommand.js";
import { getActiveHooksForProject, saveActiveHooksForProject } from "../src/core/plugins/host.js";
import { ChatLine, SlashCommandContext } from "../src/core/commands/types.js";
import { PLUGIN_SCHEMA_V2 } from "../src/core/plugins/manifest.js";

let originalCwd: string;
let tempDir: string;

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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-command-"));
    const pluginDir = path.join(tempDir, "plugins", "demo");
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
          kind: ["tool", "command"],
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
          },
        },
        null,
        2,
      ),
    );
    process.chdir(tempDir);
    saveActiveHooksForProject(tempDir, ["demo"]);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    try {
      saveActiveHooksForProject(tempDir, []);
      fs.rmSync(tempDir, { recursive: true, force: true });
    } finally {
      pluginCommand.execute("list", context([]));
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
    expect(output).toContain("kinds: tool,command");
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
});
