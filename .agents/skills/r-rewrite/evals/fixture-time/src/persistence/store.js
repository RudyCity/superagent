// Legacy persistence store — fs JSON file; RESPECTS expiry on load
// (the one correct behavior of the three). Divergent: others don't.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowMs } from "../lib/clock.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const FILE = join(DIR, "db.json");

function readAll() {
  if (!existsSync(FILE)) return {};
  return JSON.parse(readFileSync(FILE, "utf8"));
}

export function save(key, value, ttlMs) {
  mkdirSync(DIR, { recursive: true });
  const all = readAll();
  all[key] = { value: structuredClone(value), expiresAt: nowMs() + ttlMs };
  writeFileSync(FILE, JSON.stringify(all, null, 2));
  return { backend: "persistence" };
}

export function load(key) {
  const all = readAll();
  const hit = all[key];
  if (!hit) return null;
  if (nowMs() >= hit.expiresAt) {
    delete all[key];
    writeFileSync(FILE, JSON.stringify(all, null, 2));
    return null;
  }
  return structuredClone(hit.value);
}
