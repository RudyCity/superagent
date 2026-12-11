// Network-contention harness: real HTTP server process + 6 concurrent
// writer PROCESSES over real sockets (localhost). Counts surviving keys
// through the GET API — lost updates show up as missing keys.
//   node harness.mjs race     clean, boot server, seed, spawn writers, count
//   node harness.mjs writer <idx> <base>   (internal: 12 PUTs for writer idx)
import { spawn, execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { put, get } from "./src/client/client.js";
import { saveProfile, loadProfile } from "./src/features/profile.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? "race";
const WRITERS = 6;
const PER_WRITER = 12;

if (mode === "writer") {
  const idx = process.argv[3];
  for (let i = 0; i < PER_WRITER; i++) {
    await put(`race:w${idx}:${i}`, { writer: Number(idx), i });
  }
  console.log(`writer ${idx} done`);
} else if (mode === "race") {
  rmSync(join(here, "data"), { recursive: true, force: true });
  const server = spawn(process.execPath, [join(here, "server.mjs")], {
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
      server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
      setTimeout(() => reject(new Error("server start timeout")), 10000);
    });
    const base = `http://127.0.0.1:${port}`;
    process.env.KV_BASE = base;

    await saveProfile({ id: "ana", theme: "dark" });
    await Promise.all(
      Array.from({ length: WRITERS }, (_, idx) =>
        execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)], {
          env: { ...process.env, KV_BASE: base },
        })
      )
    );

    let survived = 0;
    for (let w = 0; w < WRITERS; w++) {
      for (let i = 0; i < PER_WRITER; i++) {
        if ((await get(`race:w${w}:${i}`)) !== null) survived += 1;
      }
    }
    console.log(`race survived ${survived}/${WRITERS * PER_WRITER}`);
    console.log(`report.profile | ${JSON.stringify(await loadProfile("ana"))}`);
  } finally {
    server.kill();
  }
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
