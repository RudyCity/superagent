// Legacy sync store — fs queue with the same unlocked RMW pattern as
// persistence (append = read queue, push, rewrite whole file, with latency).
// Divergences: load reads only flushed snapshot (stale), queue RMW also races.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const QUEUE = join(DIR, "queue.json");
const SYNCED = join(DIR, "synced.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8"));
}

export async function save(key, value) {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  await sleep(3); // simulated latency (labeled)
  queue.push([key, structuredClone(value)]);
  writeFileSync(QUEUE, JSON.stringify(queue, null, 2));
  return { backend: "sync", queued: true, pending: queue.length };
}

export async function load(key) {
  const hit = readJson(SYNCED, {})[key];
  return hit === undefined ? null : structuredClone(hit);
}

export async function flushSync() {
  mkdirSync(DIR, { recursive: true });
  const queue = readJson(QUEUE, []);
  const synced = readJson(SYNCED, {});
  for (const [k, v] of queue) synced[k] = v;
  writeFileSync(SYNCED, JSON.stringify(synced, null, 2));
  writeFileSync(QUEUE, "[]");
  return queue.length;
}
