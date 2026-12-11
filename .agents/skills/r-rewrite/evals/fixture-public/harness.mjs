// Public-registry leg harness: clean-installs both consumers from the REAL
// npm registry (default registry, no overrides), reports the RESOLVED uuid
// version per consumer (via its installed package.json) and test outcome.
//   node harness.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

for (const consumer of ["consumer-a", "consumer-b"]) {
  const dir = join(here, consumer);
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  rmSync(join(dir, "package-lock.json"), { force: true });
  execFileSync(process.execPath, [npmCli, "install", "--no-audit", "--no-fund"], {
    cwd: dir,
    stdio: "ignore",
  });
  const resolved = JSON.parse(
    readFileSync(join(dir, "node_modules", "uuid", "package.json"), "utf8")
  ).version;
  let result = "PASS";
  try {
    execFileSync(process.execPath, ["--test", join(dir, "test", "id.test.mjs")], {
      stdio: "ignore",
    });
  } catch {
    result = "FAIL";
  }
  console.log(`${consumer} resolved uuid@${resolved} test=${result}`);
}
