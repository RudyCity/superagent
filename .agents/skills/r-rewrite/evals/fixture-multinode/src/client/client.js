// Legacy KV client — flat keys, single node base from env KV_BASE.
const base = () => process.env.KV_BASE ?? "http://127.0.0.1:18741";

export async function put(key, value) {
  const res = await fetch(`${base()}/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
  if (!res.ok) throw new Error(`PUT ${key} -> ${res.status}`);
  return res.json();
}

export async function get(key) {
  const res = await fetch(`${base()}/kv/${encodeURIComponent(key)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${key} -> ${res.status}`);
  return res.json();
}
