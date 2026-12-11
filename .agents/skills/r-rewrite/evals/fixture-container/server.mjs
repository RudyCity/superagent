// Legacy KV node — whole-file JSON RMW in its OWN data dir (argv[2]).
// Two instances = two machines with divergent databases: no replication,
// writes to node A are invisible on node B, and concurrent PUTs to the same
// node lose updates (sleep = labeled latency simulation between read/write).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const DIR = resolve(process.argv[2] ?? "./data");
const FILE = join(DIR, "db.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readAll() {
  if (!existsSync(FILE)) return {};
  return JSON.parse(readFileSync(FILE, "utf8"));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const key = decodeURIComponent(url.pathname.replace("/kv/", ""));

  if (req.method === "PUT" && key) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const value = JSON.parse(body);
    const db = readAll();
    await sleep(8); // simulated latency (labeled)
    db[key] = value;
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify(db, null, 2));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === "GET" && key) {
    const hit = readAll()[key];
    if (hit === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(hit));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "route not found" }));
});

mkdirSync(DIR, { recursive: true });
// Container deployment: bind all interfaces on $PORT (default 8080) so the
// peer container and the host (published port) can both reach this node.
server.listen(Number(process.env.PORT || 8080), "0.0.0.0", () => {
  console.log(`PORT=${server.address().port}`);
});
