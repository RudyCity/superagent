// Legacy KV server — whole-JSON-file read-modify-write per request, NO locking.
// The sleep(8) simulates network/disk latency between read and write (labeled):
// concurrent PUTs read the same base snapshot, then each overwrites the whole
// file — earlier writers' keys are silently lost. This is the defect under test.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "data");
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
    await sleep(8); // simulated latency widens the race window (labeled)
    db[key] = value;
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
server.listen(0, "127.0.0.1", () => {
  console.log(`PORT=${server.address().port}`);
});
