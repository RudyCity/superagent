import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registeredCorePort, startCoreOrphanExit } from "../src/core/runtime/coreOrphanExit.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-orphan-exit-"));
  // The library skips test-runner environments; these tests exercise it directly.
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("dependent owner exit when the Core is gone", () => {
  it("reads the registered port from the profile", () => {
    expect(registeredCorePort(dir, {})).toBeNull();
    fs.writeFileSync(path.join(dir, "server-info-7888.json"), JSON.stringify({ port: 7888 }));
    expect(registeredCorePort(dir, {})).toBe(7888);
    expect(registeredCorePort(dir, { SUPERAGENT_CORE_PORT: "7901" })).toBe(7901);
  });

  it("never arms for a profile without a registered Core", () => {
    const exit = vi.fn();
    const stop = startCoreOrphanExit({ configDir: dir, exit, log: () => {} });
    stop();
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits only after the grace window of continuous absence", async () => {
    fs.writeFileSync(path.join(dir, "server-info-7888.json"), JSON.stringify({ port: 7888 }));
    vi.useFakeTimers();
    const exit = vi.fn();
    const alive = { value: false };
    startCoreOrphanExit({
      configDir: dir, graceMs: 5_000, intervalMs: 500,
      probe: async () => alive.value, exit, log: () => {},
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(exit).not.toHaveBeenCalled();
    alive.value = true;
    await vi.advanceTimersByTimeAsync(1_000);
    alive.value = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("honours the opt-out and the worker exclusion", () => {
    fs.writeFileSync(path.join(dir, "server-info-7888.json"), JSON.stringify({ port: 7888 }));
    const cases: Array<[string, string, string]> = [
      ["SUPERAGENT_ORPHAN_EXIT", "0", ""],
      ["SUPERAGENT_CORE_WORKER", "1", ""],
    ];
    for (const [key, value] of cases) {
      vi.stubEnv(key, value);
      const exit = vi.fn();
      const stop = startCoreOrphanExit({ configDir: dir, graceMs: 0, intervalMs: 1, probe: async () => false, exit, log: () => {} });
      stop();
      expect(exit).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
    }
  });
});
