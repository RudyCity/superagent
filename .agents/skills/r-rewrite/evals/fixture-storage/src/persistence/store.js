// Legacy persistence store — deep-clones, prefixed keys, immediate consistency.
// Divergence A: clones on read/write (safe), but its "db:" namespace is its own
// world: cache/sync features cannot see this data at all.
const db = new Map();

export function save(key, value) {
  db.set(`db:${key}`, structuredClone(value));
  return { backend: "persistence", ns: "db" };
}

export function load(key) {
  const hit = db.get(`db:${key}`);
  return hit === undefined ? null : structuredClone(hit);
}
