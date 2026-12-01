import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A dedicated config root: the slash command persists through updateSettings(),
// so this suite must never read or write the real ~/.superagent-r profile.
const isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-window-cmd-"));
process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;

const { settingAdvisorCommand } = await import("../src/core/commands/settingsCommand.js");
const { getSettings, updateSettings } = await import("../src/core/config/jsonConfig.js");

interface RenderedLine {
  type?: string;
  content: string;
}

function runCommand(args: string): RenderedLine[] {
  const lines: RenderedLine[] = [];
  const ctx = { addLine: (line: RenderedLine) => lines.push(line), agent: undefined } as any;
  settingAdvisorCommand.execute(args, ctx);
  return lines;
}

describe("/setting-advisor window=N", () => {
  beforeEach(() => {
    process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;
    updateSettings({ advisorReadRepeatWindow: 4 });
  });

  afterAll(() => {
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
  });

  it("persists the read repeat window into model-config.json", () => {
    expect(process.env.SUPERAGENT_CONFIG_DIR).toBe(isolatedConfigDir);
    expect(path.dirname(isolatedConfigDir)).toBe(os.tmpdir());

    const [line] = runCommand("window=9");
    expect(line.type).toBe("system");
    expect(line.content).toContain("read repeat window set to: 9");
    expect(getSettings().advisorReadRepeatWindow).toBe(9);

    const persisted = JSON.parse(fs.readFileSync(path.join(isolatedConfigDir, "model-config.json"), "utf8"));
    expect(persisted.settings.advisorReadRepeatWindow).toBe(9);
  });

  it("rejects values outside 2..50 without changing the current window", () => {
    runCommand("window=9");

    for (const invalid of ["window=1", "window=51", "window=abc"]) {
      const [line] = runCommand(invalid);
      expect(line.type).toBe("error");
      expect(line.content).toContain("between 2 and 50");
    }

    expect(getSettings().advisorReadRepeatWindow).toBe(9);
  });

  it("reports the window in the status table and the usage line", () => {
    runCommand("window=7");

    const [status] = runCommand("");
    expect(status.content).toContain("window    : 7");
    expect(status.content).toContain("window=N");
  });
});
