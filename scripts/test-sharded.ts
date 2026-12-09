#!/usr/bin/env bun
/**
 * Run the Vitest suite split across N shards in parallel processes.
 *
 * Why: the full suite is tail-bound. A single `vitest run` keeps at most
 * `maxWorkers` files in flight, so one very slow file occupies a worker while
 * the queue drains. `--shard=i/N` partitions the file list; spawning one
 * process per shard lets the slow tail overlap across processes and lets the
 * host use more of its cores than the global worker cap allows.
 *
 * Every test file still runs exactly once (Vitest partitions the include list),
 * so coverage is identical to a single run.
 *
 * Usage:
 *   bun scripts/test-sharded.ts                     # 4 shards, auto workers
 *   bun scripts/test-sharded.ts --shards=2 --workers=4
 *   bun scripts/test-sharded.ts --full               # include the slow tail too
 *   bun scripts/test-sharded.ts -- tests/unit.test.ts   # any Vitest args
 */
import os from "node:os";
import path from "node:path";
import { mkdirSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const passthroughSeparator = argv.indexOf("--");
const ownArgs = passthroughSeparator === -1 ? argv : argv.slice(0, passthroughSeparator);
const vitestArgs = passthroughSeparator === -1 ? [] : argv.slice(passthroughSeparator + 1);

function readOption(name: string): string | undefined {
  const withEquals = ownArgs.find((arg) => arg.startsWith(`--${name}=`));
  if (withEquals) return withEquals.slice(name.length + 3);
  const index = ownArgs.indexOf(`--${name}`);
  if (index !== -1) return ownArgs[index + 1];
  return undefined;
}

const help = ownArgs.includes("--help") || ownArgs.includes("-h");
const cpuCount = Math.max(1, os.cpus().length - 1);
const shardCount = Math.min(
  cpuCount,
  Math.max(1, Number.parseInt(readOption("shards") ?? String(Math.min(4, cpuCount)), 10) || 1),
);
const workersPerShard = Math.max(
  1,
  Number.parseInt(readOption("workers") ?? String(Math.max(2, Math.floor(cpuCount / shardCount))), 10) || 1,
);
const includeSlow = ownArgs.includes("--full");
const childEnv = includeSlow
  ? { ...process.env, SUPERAGENT_TEST_INCLUDE_SLOW: "1" }
  : { ...process.env };

// Optional: write one JSON report per shard so callers can verify that the
// union of shards covers every test file (coverage parity with a single run).
const jsonDirOption = readOption("json-dir");
const jsonDir = jsonDirOption ? path.resolve(jsonDirOption) : undefined;
if (jsonDir) mkdirSync(jsonDir, { recursive: true });

if (help) {
  console.log(
    [
      "Usage: bun scripts/test-sharded.ts [--shards=N] [--workers=N] [--full] [-- <vitest args>]",
      "",
      `Host: ${os.cpus().length} logical CPUs; default ${Math.min(4, cpuCount)} shards x workers = floor(${cpuCount}/shards).`,
      "Every test file runs exactly once across the shards.",
    ].join("\n"),
  );
  process.exit(0);
}

console.log(
  `[test:sharded] ${shardCount} shards x ${workersPerShard} workers ` +
    `(${shardCount * workersPerShard} file slots on ${os.cpus().length} logical CPUs)` +
    (includeSlow ? " [includes slow tail]" : ""),
);

const startedAt = Date.now();
const results = await Promise.all(
  Array.from({ length: shardCount }, async (_, index) => {
    const shard = index + 1;
    const shardStartedAt = Date.now();
    console.log(`[test:sharded] shard ${shard}/${shardCount} start`);
    const reportArgs = jsonDir
      ? ["--reporter=json", `--outputFile.json=${path.join(jsonDir, `shard-${shard}.json`)}`]
      : [];
    const proc = Bun.spawn(
      [
        process.execPath,
        "--bun",
        "x",
        "vitest",
        "run",
        `--shard=${shard}/${shardCount}`,
        `--maxWorkers=${workersPerShard}`,
        ...reportArgs,
        ...vitestArgs,
      ],
      {
        cwd: path.resolve(process.cwd()),
        stdio: ["ignore", "inherit", "inherit"],
        env: childEnv,
      },
    );
    const exitCode = await proc.exited;
    const seconds = ((Date.now() - shardStartedAt) / 1000).toFixed(1);
    console.log(`[test:sharded] shard ${shard}/${shardCount} ${exitCode === 0 ? "passed" : "FAILED"} in ${seconds}s`);
    return { shard, exitCode, seconds };
  }),
);

const totalSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
const failed = results.filter((result) => result.exitCode !== 0);

if (jsonDir) {
  const totals = { files: 0, tests: 0, passed: 0, failed: 0 };
  for (const result of results) {
    try {
      const report = JSON.parse(readFileSync(path.join(jsonDir, `shard-${result.shard}.json`), "utf8")) as {
        testResults: unknown[];
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
      };
      totals.files += report.testResults.length;
      totals.tests += report.numTotalTests;
      totals.passed += report.numPassedTests;
      totals.failed += report.numFailedTests;
    } catch {
      console.error(`[test:sharded] no JSON report for shard ${result.shard}`);
    }
  }
  console.log(
    `[test:sharded] union: files=${totals.files} tests=${totals.tests} passed=${totals.passed} failed=${totals.failed}`,
  );
}

console.log(
  `[test:sharded] ${shardCount - failed.length}/${shardCount} shards passed; wall ${totalSeconds}s ` +
    `(shards: ${results.map((result) => `${result.shard}=${result.seconds}s`).join(", ")})`,
);

if (failed.length > 0) {
  console.error(`[test:sharded] failed shards: ${failed.map((result) => result.shard).join(", ")}`);
  process.exit(1);
}
