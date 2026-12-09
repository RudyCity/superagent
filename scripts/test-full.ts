#!/usr/bin/env bun
/**
 * Full-coverage test run: every test file, including the measured slow tail that
 * the default `bun run test` excludes for speed (see tests/slow-tests.json).
 *
 * Use this before a release/merge, or whenever you need the complete suite.
 * Every argument is forwarded to Vitest.
 *
 *   bun scripts/test-full.ts
 *   bun scripts/test-full.ts tests/slow-tests.json --reporter=verbose
 */
const proc = Bun.spawn(
  [process.execPath, "--bun", "x", "vitest", "run", ...process.argv.slice(2)],
  {
    cwd: process.cwd(),
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, SUPERAGENT_TEST_INCLUDE_SLOW: "1" },
  },
);

process.exit(await proc.exited);
