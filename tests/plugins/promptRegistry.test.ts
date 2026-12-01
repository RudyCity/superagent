import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PromptRegistry } from "../../src/core/plugins/promptRegistry.js";
import { pluginHost } from "../../src/core/plugins/host.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";

function entry(overrides: Partial<Parameters<PromptRegistry["register"]>[0]> = {}) {
  return {
    pluginId: "demo",
    id: "demo.guidance",
    slot: "task.guidance",
    when: { regex: "demo" },
    priority: 50,
    budgetTokens: 600,
    content: "Use the demo tool for demo tasks.",
    precedence: 2,
    ...overrides,
  };
}

describe("prompt slot registry (M1)", () => {
  it("renders nothing when no plugin contributes", () => {
    const registry = new PromptRegistry();
    expect(registry.renderBlock({ userText: "anything", tier: "single" })).toBe("");
    expect(registry.renderSections({ userText: "anything", tier: "single" })).toEqual([]);
  });

  it("gates guidance by the when.regex against the current turn", () => {
    const registry = new PromptRegistry();
    registry.register(entry());

    expect(registry.renderBlock({ userText: "please demo this", tier: "single" })).toContain("[plugin:demo/demo.guidance]");
    expect(registry.renderBlock({ userText: "unrelated request", tier: "single" })).toBe("");
  });

  it("orders sections by priority then plugin id and fences provenance", () => {
    const registry = new PromptRegistry();
    registry.register(entry({ id: "late", priority: 90, content: "late" }));
    registry.register(entry({ id: "early", priority: 10, content: "early" }));

    const block = registry.renderBlock({ userText: "demo", tier: "single" });
    expect(block.indexOf("[plugin:demo/early]")).toBeLessThan(block.indexOf("[plugin:demo/late]"));
  });

  it("scopes subagent slots to the matching role only", () => {
    const registry = new PromptRegistry();
    registry.register(entry({ slot: "subagent.coder", when: { always: true }, content: "coder rule" }));

    expect(registry.renderBlock({ userText: "x", tier: "single" })).toBe("");
    expect(registry.renderBlock({ userText: "x", tier: "subagent", subagentType: "coder" })).toContain("coder rule");
    expect(registry.renderBlock({ userText: "x", tier: "subagent", subagentType: "researcher" })).toBe("");
  });

  it("truncates over-budget guidance at a paragraph boundary with a visible marker", () => {
    const registry = new PromptRegistry();
    const long = `${["paragraph one", "paragraph two", "paragraph three"].join("\n\n")}\n\n`.repeat(20);
    registry.register(entry({ budgetTokens: 20, content: long, when: { always: true } }));

    const [section] = registry.renderSections({ userText: "x", tier: "single" });
    expect(section.truncated).toBe(true);
    expect(section.text.endsWith("[truncated]")).toBe(true);
  });

  it("loads prompt contributions from a plugin folder and skips escaping paths", () => {
    const originalCwd = process.cwd();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-prompts-"));
    try {
      const pluginDir = path.join(tempDir, "plugins", "demo");
      fs.mkdirSync(path.join(pluginDir, "prompts"), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "prompts", "guidance.md"), "Demo guidance body.");
      fs.writeFileSync(
        path.join(pluginDir, "plugin.json"),
        JSON.stringify({
          $schema: PLUGIN_SCHEMA_V2,
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          description: "Prompt fixture.",
          kind: ["prompt"],
          contributes: {
            prompts: [
              { id: "demo.guidance", slot: "task.guidance", when: { always: true }, path: "prompts/guidance.md", priority: 10, budgetTokens: 200 },
              { id: "demo.escape", slot: "task.guidance", when: { always: true }, path: "../../outside.md", priority: 11, budgetTokens: 200 },
            ],
          },
        }),
      );

      process.chdir(tempDir);
      pluginHost.reload();

      const block = pluginHost.getStatuses()[0].promptIds.includes("demo.guidance")
        ? "registered"
        : "missing";
      expect(block).toBe("registered");
      expect(pluginHost.getStatuses()[0].issues.some((issue) => issue.code === "prompt_path_outside_plugin")).toBe(true);
    } finally {
      process.chdir(originalCwd);
      pluginHost.reload();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
