import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/**
 * Regression guard for the input-line freeze reported after the stdin resume
 * fix: `handleInputChange` was measured at 866 ms and 4119 ms while the agent
 * was idle. The cause was `loadModelConfig()` taking the exclusive
 * model-config lock on the READ path. `acquireLockSync` sleeps 50-150 ms per
 * retry for up to 5 s, so a concurrent Superagent process writing the config
 * froze the TUI thread.
 *
 * Writers publish atomically (unique temp file + rename), therefore reads must
 * never wait for the write lock.
 */

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-config-lock-"));
process.env.SUPERAGENT_CONFIG_DIR = profileDir;
// Without this, Vitest appends a worker/pid suffix to the lock name and the
// holder below would create a different file than the one the code under test
// uses. The plain production lock name is what this regression is about.
process.env.SUPERAGENT_TEST_NO_LOCK_SUFFIX = "1";

const configPath = path.join(profileDir, "model-config.json");
const lockPath = `${configPath}.lock`;

/** A live child process owns the lock file, exactly like a concurrent writer. */
function holdConfigLock(holdMs: number): { done: Promise<void>; ready: Promise<void> } {
  const code = [
    `const fs = require("fs");`,
    `const lock = ${JSON.stringify(lockPath)};`,
    `const fd = fs.openSync(lock, "wx");`,
    `fs.writeFileSync(fd, process.pid + ":0:" + Date.now());`,
    `fs.closeSync(fd);`,
    `setTimeout(() => { try { fs.unlinkSync(lock); } catch {} process.exit(0); }, ${holdMs});`,
  ].join("\n");
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  const done = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  const ready = (async () => {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(lockPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  return { done, ready };
}

function writeValidConfig(providerId: string): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        providers: [
          {
            id: providerId,
            name: "Probe Provider",
            type: "openai",
            apiKey: "sk-probe",
            baseUrl: "https://probe.example/v1",
          },
        ],
        settings: {},
      },
      null,
      2
    ),
    "utf-8"
  );
}

let jsonConfig: typeof import("../src/core/config/jsonConfig.js");

beforeAll(async () => {
  writeValidConfig("probe-provider");
  jsonConfig = await import("../src/core/config/jsonConfig.js");
});

afterAll(() => {
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {}
});

describe("model-config read path is lock-free", () => {
  it("returns promptly while another process holds the config lock", async () => {
    const holder = holdConfigLock(1500);
    await holder.ready;
    expect(fs.existsSync(lockPath)).toBe(true);

    jsonConfig.clearModelConfigCache();
    const startedAt = performance.now();
    const config = jsonConfig.loadModelConfig();
    const elapsedMs = performance.now() - startedAt;

    expect(config.providers?.[0]?.id).toBe("probe-provider");
    // Before the fix this waited for the holder (or the 5 s timeout).
    expect(elapsedMs).toBeLessThan(400);

    await holder.done;
  }, 15000);

  it("bounds the retry window when the file stays unreadable", () => {
    fs.writeFileSync(configPath, "", "utf-8");
    jsonConfig.clearModelConfigCache();
    const startedAt = performance.now();
    const config = jsonConfig.loadModelConfig();
    const elapsedMs = performance.now() - startedAt;

    // Retries are intentionally short: they run on the interactive thread.
    expect(elapsedMs).toBeLessThan(1000);
    expect(Array.isArray(config.providers)).toBe(true);

    writeValidConfig("probe-provider");
    jsonConfig.clearModelConfigCache();
    expect(jsonConfig.loadModelConfig().providers?.[0]?.id).toBe("probe-provider");
  }, 15000);
});

describe("model-config write path keeps exclusive access", () => {
  it("waits for a concurrent writer before publishing", async () => {
    writeValidConfig("probe-provider");
    jsonConfig.clearModelConfigCache();
    const base = jsonConfig.loadModelConfig();

    const holder = holdConfigLock(300);
    await holder.ready;

    const startedAt = performance.now();
    const saved = jsonConfig.saveModelConfig(base);
    const elapsedMs = performance.now() - startedAt;

    await holder.done;
    expect(saved).toBe(true);
    // The write path still serializes on the lock, so it waits for the holder.
    expect(elapsedMs).toBeGreaterThan(200);

    jsonConfig.clearModelConfigCache();
    const reread = jsonConfig.loadModelConfig();
    expect(reread.providers?.[0]?.id).toBe("probe-provider");
  }, 20000);
});
