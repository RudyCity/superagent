// Legacy cache store — in-memory Map, stores REFERENCES (mutation leaks).
// Divergence: volatile (gone after restart), reference semantics, own silo.
const cache = new Map();

export function save(key, value) {
  cache.set(key, value);
  return { backend: "cache" };
}

export function load(key) {
  return cache.get(key) ?? null;
}
