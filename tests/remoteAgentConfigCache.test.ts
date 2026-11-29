import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Regression guard for the DPAPI hydration storm.
 *
 * `isMuseRunnerActive()` runs three times per App render. It used to resolve
 * `botTokenSecretRef` on every call, and on Windows that resolution spawns
 * PowerShell synchronously for DPAPI decryption (measured 0.6-3.0 s per call).
 * Typing was therefore costing seconds per keystroke.
 */

const mocks = vi.hoisted(() => ({
  load: vi.fn(() => "telegram-token"),
  store: vi.fn(() => "muse.telegram.default"),
  remove: vi.fn(() => true),
  inspect: vi.fn(() => ({ configured: true, storage: "dpapi-current-user", platformProtected: true })),
}));

vi.mock("../src/core/remoteAgent/remoteAgentSecretStore.js", () => ({
  loadRemoteAgentSecret: mocks.load,
  storeRemoteAgentSecret: mocks.store,
  deleteRemoteAgentSecret: mocks.remove,
  inspectRemoteAgentSecret: mocks.inspect,
}));

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-remote-cfg-"));
process.env.SUPERAGENT_CONFIG_DIR = profileDir;
const configPath = path.join(profileDir, "remote-agent.json");

function writeConfig(overrides: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        asRunner: false,
        transport: "websocket",
        wsToken: "ws-token",
        groupId: 1,
        museBotId: 2,
        botTokenSecretRef: "muse.telegram.default",
        ...overrides,
      },
      null,
      2
    ),
    "utf-8"
  );
}

let config: typeof import("../src/core/remoteAgent/config.js");

beforeAll(async () => {
  writeConfig();
  config = await import("../src/core/remoteAgent/config.js");
});

beforeEach(() => {
  config.clearRemoteAgentConfigCache();
  mocks.load.mockClear();
  mocks.store.mockClear();
  writeConfig();
});

afterAll(() => {
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {}
});

describe("remote-agent activity checks never hydrate secrets", () => {
  it("does not resolve the secret reference from the render path", () => {
    for (let i = 0; i < 30; i++) {
      config.isMuseRunnerActive();
    }
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("keeps reporting the configured state from the secret reference alone", () => {
    writeConfig({ asRunner: true, transport: "telegram", groupId: 1, museBotId: 2 });
    expect(config.isMuseRunnerActive()).toBe(true);
    expect(mocks.load).not.toHaveBeenCalled();
  });
});

describe("remote-agent config caching", () => {
  it("hydrates once and reuses the parsed document", () => {
    for (let i = 0; i < 10; i++) {
      expect(config.loadRemoteAgentConfig().botToken).toBe("telegram-token");
    }
    expect(mocks.load).toHaveBeenCalledTimes(1);
  });

  it("serves the persisted document without hydrating when asked", () => {
    const raw = config.loadRemoteAgentConfig(undefined, { hydrateSecrets: false });
    expect(raw.botToken).toBeUndefined();
    expect(raw.botTokenSecretRef).toBe("muse.telegram.default");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("picks up a rewritten config file", () => {
    expect(config.loadRemoteAgentConfig().asRunner).toBe(false);
    writeConfig({ asRunner: true, wsToken: "ws-token-rotated" });
    const reloaded = config.loadRemoteAgentConfig();
    expect(reloaded.asRunner).toBe(true);
    expect(reloaded.wsToken).toBe("ws-token-rotated");
  });

  it("re-hydrates after an explicit cache clear", () => {
    config.loadRemoteAgentConfig();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    config.clearRemoteAgentConfigCache();
    config.loadRemoteAgentConfig();
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });
});
