// Multi-node surrogate harness: TWO server processes with SEPARATE data
// dirs (two machines), writers split across nodes over real sockets.
//   node harness.mjs race                  full scenario (self-orchestrated)
//   node harness.mjs writer <idx> <base>   internal: 12 PUTs for writer idx
// Metrics: union-survivors (visible anywhere), both-visible (consistent
// across nodes), profile-from-B (seeded on A, read from B).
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

function startServer(dir) {
  const child = spawn(process.execPath, [join(here, "server.mjs"), dir], {
    cwd: here,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const portPromise = new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/PORT=(\d+)/);
      if (m) resolve(m[1]);
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}`)));
    setTimeout(() => reject(new Error("server start timeout")), 10000);
  });
  return { child, portPromise };
}

if (mode === "writer") {
  const idx = process.argv[3];
  for (let i = 0; i < PER_WRITER; i++) {
    await put(`race:w${idx}:${i}`, { writer: Number(idx), i });
  }
  console.log(`writer ${idx} done`);
} else if (mode === "race") {
  const dirA = join(here, "data", "nodeA");
  const dirB = join(here, "data", "nodeB");
  rmSync(join(here, "data"), { recursive: true, force: true });
  const a = startServer(dirA);
  const b = startServer(dirB);
  try {
    const [portA, portB] = await Promise.all([a.portPromise, b.portPromise]);
    const baseA = `http://127.0.0.1:${portA}`;
    const baseB = `http://127.0.0.1:${portB}`;

    process.env.KV_BASE = baseA;
    await saveProfile({ id: "ana", theme: "dark" });

    await Promise.all(
      Array.from({ length: WRITERS }, (_, idx) =>
        execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)], {
          env: { ...process.env, KV_BASE: idx < 3 ? baseA : baseB },
        })
      )
    );

    let union = 0;
    let both = 0;
    for (let w = 0; w < WRITERS; w++) {
      for (let i = 0; i < PER_WRITER; i++) {
        const key = `race:w${w}:${i}`;
        process.env.KV_BASE = baseA;
        const onA = (await get(key)) !== null;
        process.env.KV_BASE = baseB;
        const onB = (await get(key)) !== null;
        if (onA || onB) union += 1;
        if (onA && onB) both += 1;
      }
    }
    console.log(`race union ${union}/${WRITERS * PER_WRITER} both-visible ${both}/${WRITERS * PER_WRITER}`);

    process.env.KV_BASE = baseB;
    console.log(`report.profile-from-B | ${JSON.stringify(await loadProfile("ana"))}`);
  } finally {
    a.child.kill();
    b.child.kill();
  }
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
