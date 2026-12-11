// Legacy sync store — REAL fs queue: save appends to queue.json, load reads
// synced.json only. Divergence: stale across restarts too (queue survives on
// disk but load ignores it until flushSync, which settings flow never calls).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const QUEUE = join(DIR, "queue.json");
const SYNCED = join(DIR, "synced.json");

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function save(key, value) {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  queue.push([key, structuredClone(value)]);
  writeFileSync(QUEUE, JSON.stringify(queue, null, 2));
  return { backend: "sync", queued: true, pending: queue.length };
}

export function load(key) {
  const hit = readJson(SYNCED, {})[key];
  return hit === undefined ? null : structuredClone(hit);
}

export function flushSync() {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  const synced = readJson(SYNCED, {});
  for (const [k, v] of queue) synced[k] = v;
  writeFileSync(SYNCED, JSON.stringify(synced, null, 2));
  writeFileSync(QUEUE, "[]");
  return queue.length;
}
