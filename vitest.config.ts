import { defineConfig } from "vitest/config";
import os from "os";
import slowTests from "./tests/slow-tests.json" with { type: "json" };

// The measured slow tail (files whose test time is >= 60s) is excluded from the
// default run so the inner loop stays fast; `bun scripts/test-full.ts` (or
// SUPERAGENT_TEST_INCLUDE_SLOW=1) runs every test file, tail included.
const includeSlowTests = process.env.SUPERAGENT_TEST_INCLUDE_SLOW === "1";
const slowTestExcludes = includeSlowTests ? [] : slowTests.files;

// Keep one worker per file slot, but do not leave cores idle: the suite is
// module-load bound. Measured on a 16-logical-CPU Windows host (tail excluded):
// 6 workers = 318s full suite / 6.45s on a fixed 48-file subset; 10 workers =
// 265s full suite / 5.19s subset (~-18%). The cap still scales down on smaller
// machines and can be overridden explicitly for dedicated or CI hosts.
const requestedWorkers = Number.parseInt(process.env.SUPERAGENT_TEST_MAX_WORKERS ?? "", 10);
const maxWorkers =
  Number.isFinite(requestedWorkers) && requestedWorkers > 0
    ? requestedWorkers
    : Math.min(10, Math.max(1, os.cpus().length - 1));

export default defineConfig({
  test: {
    globals: true,
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules", "dist", ".agents", ".git", ...slowTestExcludes],
    globalSetup: ["tests/globalSetup.ts"],
    setupFiles: ["tests/setup.ts"],
    testTimeout: 30000,
    pool: "forks",
    // Do not run the suite with `--no-isolate`. The suite relies on per-file
    // module mocks (tests/setup.ts plus tests/mocks/optionalEsmSpies.ts); with a
    // shared module graph those mocks no longer apply and `vi.spyOn(...)` throws
    // "Module namespace is not configurable". A full no-isolate run collapsed
    // after 33 files with 1,239 errors (2026-12-09) and was not faster on a
    // 200-file sample, so per-file isolation stays on.
    isolate: true,
    maxWorkers,
    minWorkers: 1,
    // Persist Vite's per-module transform output across workers and runs. On a
    // fixed 48-file subset this cut median wall time from 9.70s to 7.02s (-28%)
    // and a single-file run from 7.4s to 2.9s. Transform results are keyed by
    // file content, so edited files are re-transformed. Vitest still marks this
    // option experimental: disable with `vitest run --no-cache`.
    experimental: {
      fsModuleCache: true,
    },
  },
});
