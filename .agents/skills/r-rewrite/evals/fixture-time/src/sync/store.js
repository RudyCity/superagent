// Legacy sync store — fs queue + snapshot. Load reads snapshot and returns
// entries REGARDLESS of expiry; flush copies queued entries (including ones
// that expired while queued) into the snapshot: expired entries RESURRECT.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowMs } from "../lib/clock.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const QUEUE = join(DIR, "queue.json");
const SYNCED = join(DIR, "synced.json");

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function save(key, value, ttlMs) {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  queue.push([key, { value: structuredClone(value), expiresAt: nowMs() + ttlMs }]);
  writeFileSync(QUEUE, JSON.stringify(queue, null, 2));
  return { backend: "sync", queued: true, pending: queue.length };
}

export function load(key) {
  const hit = readJson(SYNCED, {})[key];
  return hit ? structuredClone(hit.value) : null; // BUG: no expiry check
}

export function flushSync() {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  const synced = readJson(SYNCED, {});
  for (const [k, v] of queue) synced[k] = v; // BUG: expired entries resurrect
  writeFileSync(SYNCED, JSON.stringify(synced, null, 2));
  writeFileSync(QUEUE, "[]");
  return queue.length;
}
