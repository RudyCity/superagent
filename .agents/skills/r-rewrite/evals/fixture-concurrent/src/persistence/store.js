// Legacy persistence store — whole-file JSON read-modify-write, NO locking.
// The sleep(3) simulates fs/network latency between read and write (labeled
// simulation): concurrent processes interleave RMW cycles and silently lose
// each other's updates. This is the concurrency defect under test.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const FILE = join(DIR, "db.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readAll() {
  if (!existsSync(FILE)) return {};
  return JSON.parse(readFileSync(FILE, "utf8"));
}

export async function save(key, value) {
  mkdirSync(DIR, { recursive: true });
  const all = readAll();
  await sleep(3); // simulated latency widens the race window (labeled)
  all[key] = structuredClone(value);
  writeFileSync(FILE, JSON.stringify(all, null, 2));
  return { backend: "persistence" };
}

export async function load(key) {
  const hit = readAll()[key];
  return hit === undefined ? null : structuredClone(hit);
}
