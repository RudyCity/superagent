// Legacy persistence store — REAL fs-backed JSON file, clone-safe, immediate.
// Divergence: durable across restarts, but its db.json silo is invisible to
// cache/sync features (same logical user, three separate worlds).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const FILE = join(DIR, "db.json");

function readAll() {
  if (!existsSync(FILE)) return {};
  return JSON.parse(readFileSync(FILE, "utf8"));
}

export function save(key, value) {
  mkdirSync(DIR, { recursive: true });
  const all = readAll();
  all[key] = structuredClone(value);
  writeFileSync(FILE, JSON.stringify(all, null, 2));
  return { backend: "persistence" };
}

export function load(key) {
  const hit = readAll()[key];
  return hit === undefined ? null : structuredClone(hit);
}
