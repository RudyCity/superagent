/**
 * `/setting-fastpath-rules` contract.
 *
 * The command lives in its own module on purpose: settingsCommand.ts is already
 * past the 1000-line project limit, and this keeps the fast-path budget knob in
 * one place. Tests avoid the write path so they never touch the real
 * ~/.superagent-r/model-config.json.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  parseFastPathRulesLines,
  settingFastPathRulesCommand,
  FASTPATH_RULES_MAX,
  FASTPATH_RULES_MIN,
} from "../src/core/commands/guidelinesSettingsCommand.js";
import { registry } from "../src/core/commands/registry.js";

function fakeCtx() {
  const lines: Array<{ type: string; content: string }> = [];
  return {
    lines,
    addLine: (line: { type: string; content: string }) => {
      lines.push(line);
    },
  };
}

describe("parseFastPathRulesLines", () => {
  it("accepts the documented range", () => {
    expect(parseFastPathRulesLines("0")).toBe(FASTPATH_RULES_MIN);
    expect(parseFastPathRulesLines("40")).toBe(40);
    expect(parseFastPathRulesLines("300")).toBe(FASTPATH_RULES_MAX);
    expect(parseFastPathRulesLines(" 12 ")).toBe(12);
  });

  it("rejects everything outside the range or not a plain integer", () => {
    expect(parseFastPathRulesLines("")).toBeNull();
    expect(parseFastPathRulesLines("301")).toBeNull();
    expect(parseFastPathRulesLines("-1")).toBeNull();
    expect(parseFastPathRulesLines("4.5")).toBeNull();
    expect(parseFastPathRulesLines("1e3")).toBeNull();
    expect(parseFastPathRulesLines("forty")).toBeNull();
  });
});

describe("/setting-fastpath-rules", () => {
  it("is registered under its name and alias", () => {
    expect(registry.get("setting-fastpath-rules")).toBe(settingFastPathRulesCommand);
    expect(registry.get("setting-guidelines-rules")).toBe(settingFastPathRulesCommand);
  });

  it("prints usage and the current value when called without an argument", async () => {
    const ctx = fakeCtx();
    await settingFastPathRulesCommand.execute("", ctx as any);

    expect(ctx.lines).toHaveLength(1);
    expect(ctx.lines[0].type).toBe("system");
    expect(ctx.lines[0].content).toContain("Usage: /setting-fastpath-rules <0-300>");
    expect(ctx.lines[0].content).toContain("Current value:");
  });

  it("rejects an out-of-range value without writing settings", async () => {
    const ctx = fakeCtx();
    await settingFastPathRulesCommand.execute("999", ctx as any);

    expect(ctx.lines).toHaveLength(1);
    expect(ctx.lines[0].type).toBe("error");
    expect(ctx.lines[0].content).toContain("between 0 and 300");
  });

  it("is advertised in the /help listing", async () => {
    const src = await fs.promises.readFile(
      path.resolve(__dirname, "../src/core/commands/coreCommands.ts"),
      "utf-8"
    );
    expect(src).toContain("/setting-fastpath-rules <0-300>");
  });
});
