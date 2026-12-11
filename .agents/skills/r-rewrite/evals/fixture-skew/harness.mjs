// Partition + clock-skew + dropped-heal harness.
// Two server processes, separate data dirs. Writers split by node write
// distinct keys + one contended key. Heal phase: gossip via GET /dump +
// POST /sync both ways, BUT the first A->B attempt is DROPPED (simulated
// message loss) — convergence requires retry. Node B runs with clock skew
// SKEW_B_MS (env, default 0; try +60000 / -60000): a correct merge rule must
// produce the SAME contended winner regardless of skew sign.
//   node harness.mjs race                (skew from env SKEW_B_MS)
//   node harness.mjs writer <idx> <base> (internal)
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
const SKEW_B = process.env.SKEW_B_MS ?? "0";

function startServer(dir, skewMs, nodeId) {
  const child = spawn(process.execPath, [join(here, "server.mjs"), dir], {
    cwd: here,
    env: { ...process.env, SKEW_MS: String(skewMs), NODE_ID: nodeId },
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

async function contendedOn(base) {
  process.env.KV_BASE = base;
  return get("race:contended");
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
  const a = startServer(dirA, 0, "A");
  const b = startServer(dirB, SKEW_B, "B");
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

    // Heal with simulated message loss: first A->B attempt is dropped.
    let dropped = 0;
    let healed = false;
    for (let attempt = 1; attempt <= 3 && !healed; attempt++) {
      if (attempt === 1) {
        dropped += 1; // DROP: skip A->B on attempt 1 (simulated loss)
      } else {
        await trySync(baseA, baseB);
      }
      await trySync(baseB, baseA);
      const va = await contendedOn(baseA);
      const vb = await contendedOn(baseB);
      healed = JSON.stringify(va) === JSON.stringify(vb) && va !== null;
    }
    console.log(`heal dropped=${dropped} converged=${healed}`);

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
    const contendedA = await contendedOn(baseA);
    const contendedB = await contendedOn(baseB);
    console.log(
      `race skewB=${SKEW_B} union ${union}/${WRITERS * PER_WRITER} both-visible ${both}/${WRITERS * PER_WRITER} contended A=${JSON.stringify(contendedA)} B=${JSON.stringify(contendedB)} converged=${healed}`
    );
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
