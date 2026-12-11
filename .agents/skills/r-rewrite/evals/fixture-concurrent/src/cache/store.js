// Legacy cache store — in-memory Map of references.
// Divergences: volatile across restart, not shared across processes at all,
// mutation of a loaded object mutates stored state.
const cache = new Map();

export function save(key, value) {
  cache.set(key, value);
  return { backend: "cache" };
}

export function load(key) {
  return cache.get(key) ?? null;
}
