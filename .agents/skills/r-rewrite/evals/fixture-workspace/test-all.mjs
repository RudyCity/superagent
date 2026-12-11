// Root test runner: discovers packages/<pkg>/test/*.test.mjs and runs them
// in ONE node --test invocation (module graph shared per process, like CI).
import { execFileSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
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
