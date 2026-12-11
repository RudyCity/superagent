// Registry-leg harness: boots the local registry server, installs both
// registry-leg consumers FROM it (version negotiation via semver ranges),
// runs their tests, and reports the resolved money-lib version per consumer.
//   node registry-harness.mjs
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

async function npm(args, cwd) {
  return execFileAsync(process.execPath, [npmCli, ...args], { cwd });
}

const server = spawn(process.execPath, [join(here, "registry-server.mjs")], {
  cwd: here,
  stdio: ["ignore", "pipe", "inherit"],
});

try {
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    server.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/PORT=(\d+)/);
      if (m) resolve(m[1]);
    });
    server.on("exit", (code) => reject(new Error(`registry exited ${code}`)));
    setTimeout(() => reject(new Error("registry start timeout")), 10000);
  });
  const registry = `http://127.0.0.1:${port}/`;
  console.log(`registry at ${registry}`);

  for (const consumer of ["consumer-a", "consumer-b"]) {
    const dir = join(here, "registry-leg", consumer);
    writeFileSync(join(dir, ".npmrc"), `registry=${registry}\n`);
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    rmSync(join(dir, "package-lock.json"), { force: true });
    await npm(["install", "--no-audit", "--no-fund"], dir);
    const resolved = JSON.parse(
      readFileSync(join(dir, "node_modules", "money-lib", "package.json"), "utf8")
    ).version;
    let result = "PASS";
    try {
      await execFileAsync(process.execPath, ["--test", join(dir, "test", "money.test.mjs")]);
    } catch {
      result = "FAIL";
    }
    console.log(`${consumer} resolved money-lib@${resolved} test=${result}`);
  }
} finally {
  server.kill();
}
