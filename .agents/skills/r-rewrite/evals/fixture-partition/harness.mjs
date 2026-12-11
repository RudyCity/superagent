// Partition harness: two server processes with SEPARATE data dirs.
// Phase 1 (partition): writers 0-2 hit node A, writers 3-5 hit node B;
//   each writes 10 distinct keys + repeatedly overwrites one CONTENDED key
//   with a node-specific value -> divergence by construction.
// Phase 2 (heal): harness attempts gossip sync both ways via GET /dump and
//   POST /sync (legacy nodes: 404 -> no convergence, which is the defect).
// Metrics: distinct union, both-visible, contended values per node, converged?
//   node harness.mjs race | writer <idx> <base> (internal)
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
const PER_WRITER = 10;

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

async function trySync(fromBase, toBase) {
  const dumpRes = await fetch(`${fromBase}/dump`).catch(() => null);
  if (!dumpRes || !dumpRes.ok) return false;
  const entries = await dumpRes.json();
  const syncRes = await fetch(`${toBase}/sync`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(entries),
  }).catch(() => null);
  return Boolean(syncRes && syncRes.ok);
}

if (mode === "writer") {
  const idx = process.argv[3];
  const nodeTag = Number(idx) < 3 ? "A" : "B";
  for (let i = 0; i < PER_WRITER; i++) {
    await put(`race:w${idx}:${i}`, { writer: Number(idx), i });
    await put("race:contended", `${nodeTag}-w${idx}-${i}`);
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

    // Heal attempt (partition ends): gossip both ways if endpoints exist.
    const syncedAB = await trySync(baseA, baseB);
    const syncedBA = await trySync(baseB, baseA);
    console.log(`heal sync A->B=${syncedAB} B->A=${syncedBA}`);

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
    process.env.KV_BASE = baseA;
    const contendedA = await get("race:contended");
    process.env.KV_BASE = baseB;
    const contendedB = await get("race:contended");
    const converged = JSON.stringify(contendedA) === JSON.stringify(contendedB);
    console.log(
      `race union ${union}/${WRITERS * PER_WRITER} both-visible ${both}/${WRITERS * PER_WRITER} contended A=${JSON.stringify(contendedA)} B=${JSON.stringify(contendedB)} converged=${converged}`
    );
    console.log(`report.profile-from-B | ${JSON.stringify(await loadProfile("ana"))}`);
  } finally {
    a.child.kill();
    b.child.kill();
  }
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
