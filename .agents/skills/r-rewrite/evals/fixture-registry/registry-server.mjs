// Minimal local npm registry (offline external-graph surrogate).
// Serves a packument for money-lib with versions 1.0.0 + 2.0.0 and streams
// the vendored tarballs. Version negotiation happens client-side (semver
// ranges from each consumer's package.json against this packument), exactly
// like a real registry resolves ^1.0.0 vs >=1.0.0.
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const vendor = join(here, "vendor");

const server = createServer((req, res) => {
  const base = `http://${req.headers.host}`;
  const path = new URL(req.url, base).pathname;

  if (path === "/-/ping") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }

  if (path === "/money-lib") {
    const version = (v) => ({
      name: "money-lib",
      version: v,
      dist: { tarball: `${base}/money-lib-${v}.tgz` },
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        name: "money-lib",
        "dist-tags": { latest: "2.0.0" },
        versions: { "1.0.0": version("1.0.0"), "2.0.0": version("2.0.0") },
      })
    );
    return;
  }

  const tarball = path.match(/^\/money-lib-(1\.0\.0|2\.0\.0)\.tgz$/);
  if (tarball) {
    const file = join(vendor, `money-lib-${tarball[1]}.tgz`);
    if (!existsSync(file)) {
      res.writeHead(404).end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    createReadStream(file).pipe(res);
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(0, "127.0.0.1", () => {
  console.log(`PORT=${server.address().port}`);
});
