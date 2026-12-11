// Legacy cache store — stores REFERENCES, no prefix, no clone.
// Divergence B: mutating a loaded object mutates the stored one (leak);
// and it shares nothing with persistence — same key, different universe.
const cache = new Map();

export function save(key, value) {
  cache.set(key, value);
  return { backend: "cache", ns: "(none)" };
}

export function load(key) {
  return cache.get(key) ?? null;
}
