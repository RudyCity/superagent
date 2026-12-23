import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { delegateBridge } from "../src/core/delegate/bridge.js";
import {
  delegateBridgeControlStatus,
  startDelegateBridgeExplicit,
  stopDelegateBridgeExplicit,
} from "../src/core/delegate/lifecycle.js";
import { readDelegateListenerPreference } from "../src/core/delegate/delegateListenerPreference.js";

const savedConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
let tmp = "";

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = savedConfigDir;
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function useTmpConfigDir(): void {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-lifecycle-"));
  process.env.SUPERAGENT_CONFIG_DIR = tmp;
}

describe("delegate bridge supervisor control", () => {
  it("reports a stopped bridge with handover fields only (no pairing secrets)", () => {
    expect(delegateBridge.isRunning()).toBe(false);
    const status = delegateBridgeControlStatus();
    expect(status).toEqual({
      running: false,
      port: 17341,
      openSockets: 0,
      pendingRequests: 0,
      activeProfiles: [],
    });
    expect(JSON.stringify(status)).not.toContain("pairing");
  });

  it("explicit stop records the persistent listener preference", async () => {
    useTmpConfigDir();
    const status = await stopDelegateBridgeExplicit();
    expect(status.running).toBe(false);
    expect(readDelegateListenerPreference()).toBe(false);
  });

  it("explicit start refuses in the test environment without writing a preference", async () => {
    useTmpConfigDir();
    await expect(startDelegateBridgeExplicit())
      .rejects.toThrow("DELEGATE_BRIDGE_START_REFUSED");
    // First-install default (no file written on refusal).
    expect(readDelegateListenerPreference()).toBe(true);
  });
});
