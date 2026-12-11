// Root test runner: packages/<pkg>/test/*.test.mjs in one node --test run.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const files = [];
for (const pkg of readdirSync("packages")) {
  const testDir = join("packages", pkg, "test");
  if (!existsSync(testDir)) continue;
  for (const f of readdirSync(testDir)) {
    if (f.endsWith(".test.mjs")) files.push(join(testDir, f));
  }
}
files.sort();
console.log(`running ${files.length} test files`);
try {
  execFileSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
} catch (e) {
  process.exit(e.status ?? 1);
}
