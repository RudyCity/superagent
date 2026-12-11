// Rebuilds the vendored registry tarballs from vendor sources:
//   node build-registry.mjs   → vendor/money-lib-1.0.0.tgz, vendor/money-lib-2.0.0.tgz
// Committed tarballs are the install artifacts; this script proves provenance.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dest = join(here, "vendor");
// Invoke npm's CLI entrypoint with the current node binary: avoids
// Windows .cmd spawn restrictions (EINVAL) and PATH/shell quoting issues.
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
for (const v of ["money-lib-1.0.0", "money-lib-2.0.0"]) {
  execFileSync(process.execPath, [npmCli, "pack", "--pack-destination", dest], {
    cwd: join(here, "vendor", v),
    stdio: "inherit",
  });
}
console.log("registry tarballs rebuilt");
