// Legacy cache store — in-memory; records expiresAt but load IGNORES it.
// Bug: sessions outlive their TTL forever within a process lifetime.
const cache = new Map();

export function save(key, value, ttlMs) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return { backend: "cache" };
}

export function load(key) {
  const hit = cache.get(key);
  return hit ? hit.value : null; // BUG: expiry never checked here
}
