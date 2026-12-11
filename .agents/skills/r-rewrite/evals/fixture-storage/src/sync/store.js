// Legacy sync store — save only ENQUEUES; load reads last-flushed snapshot.
// Divergence C: read-after-write is stale until flushSync() (nobody calls it
// in settings flow); clones at enqueue time, third semantics of the three.
const remote = new Map();
const queue = [];

export function save(key, value) {
  queue.push([key, structuredClone(value)]);
  return { backend: "sync", queued: true, pending: queue.length };
}

export function load(key) {
  const hit = remote.get(key);
  return hit === undefined ? null : structuredClone(hit);
}

export function flushSync() {
  for (const [k, v] of queue) remote.set(k, v);
  return queue.splice(0, queue.length).length;
}
