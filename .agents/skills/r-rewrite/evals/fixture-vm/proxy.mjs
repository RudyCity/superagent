// Partition proxy: ALL client traffic to both nodes flows through here.
//   argv: node proxy.mjs <baseA> <baseB>   (e.g. http://127.0.0.1:5001 ...)
// Routes: /A/* -> nodeA, /B/* -> nodeB (prefix stripped).
// Control: POST /control/partition | /control/heal-delayed | /control/heal
//          GET  /control/stats -> {mode, dropped, delayed}
// Semantics:
// - partition:     /kv traffic passes (local writes accepted), inter-node
//                  sync paths (/dump, /sync) are BLOCKED (503).
// - heal-delayed:  sync paths delayed 250ms and the first 2 sync POSTs are
//                  DROPPED (503) — convergence requires retry.
// - heal:          clean forwarding.
import { createServer } from "node:http";

const [baseA, baseB] = process.argv.slice(2);
const targets = { A: baseA, B: baseB };
let mode = "heal";
let dropRemaining = 0;
const stats = { dropped: 0, delayed: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname.startsWith("/control/")) {
    if (url.pathname === "/control/stats") return sendJson(res, 200, { mode, ...stats });
    if (url.pathname === "/control/partition") mode = "partition";
    else if (url.pathname === "/control/heal-delayed") { mode = "heal-delayed"; dropRemaining = 2; }
    else if (url.pathname === "/control/heal") mode = "heal";
    else return sendJson(res, 404, { error: "unknown control" });
    return sendJson(res, 200, { mode, ...stats });
  }

  const segments = url.pathname.split("/").filter(Boolean);
  const node = segments[0];
  const rest = "/" + segments.slice(1).join("/");
  const isSync = rest.startsWith("/dump") || rest.startsWith("/sync");

  if (mode === "partition" && isSync) {
    stats.dropped += 1;
    return sendJson(res, 503, { error: "partitioned" });
  }
  if (mode === "heal-delayed" && isSync) {
    if (req.method === "POST" && dropRemaining > 0) {
      dropRemaining -= 1;
      stats.dropped += 1;
      return sendJson(res, 503, { error: "dropped in transit (simulated)" });
    }
    stats.delayed += 1;
    await sleep(250);
  }

  const target = targets[node];
  if (!target) return sendJson(res, 404, { error: "unknown node" });

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);

  try {
    const upstream = await fetch(`${target}${rest}${url.search}`, {
      method: req.method,
      headers: { "content-type": "application/json" },
      body: body.length ? body : undefined,
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { error: `upstream ${node} unreachable: ${e.message}` });
  }
});

server.listen(0, "127.0.0.1", () => {
  console.log(`PORT=${server.address().port}`);
});
