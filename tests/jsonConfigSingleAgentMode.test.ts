/**
 * Legacy `settings.singleAgentMode` compatibility.
 *
 * The retired multi-agent mode exposed `getSingleAgentMode()` /
 * `setSingleAgentMode()` so a config could force single-agent execution.
 * Single-agent is now the only execution mode, so both helpers are gone.
 * Existing config files that still carry `settings.singleAgentMode` must keep
 * loading, and the inert key survives a load/save round-trip untouched.
 */
import { afterAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const configDir = path.join(os.tmpdir(), `superagent-legacy-single-agent-${process.pid}`);
const originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
fs.rmSync(configDir, { recursive: true, force: true });
process.env.SUPERAGENT_CONFIG_DIR = configDir;

const { clearModelConfigCache, loadModelConfig, saveModelConfig } = await import(
  "../src/core/config/jsonConfig.js"
);

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
  try {
    fs.rmSync(configDir, { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
});

describe("legacy settings.singleAgentMode", () => {
  it("loads a config file that still carries the retired flag", () => {
    const config = loadModelConfig();
    config.settings = { ...(config.settings ?? {}), singleAgentMode: true } as typeof config.settings;
    expect(saveModelConfig(config)).toBe(true);

    clearModelConfigCache();
    const reloaded = loadModelConfig();
    expect((reloaded.settings as Record<string, unknown> | undefined)?.singleAgentMode).toBe(true);
  });

  it("keeps the inert flag through a later settings write", () => {
    const config = loadModelConfig();
    config.settings = { ...(config.settings ?? {}), concurrencyLimit: 3 } as typeof config.settings;
    expect(saveModelConfig(config)).toBe(true);

    clearModelConfigCache();
    const reloaded = loadModelConfig();
    expect(reloaded.settings?.concurrencyLimit).toBe(3);
    expect((reloaded.settings as Record<string, unknown> | undefined)?.singleAgentMode).toBe(true);
  });
});
