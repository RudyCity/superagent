// Partitioned-network surrogate harness.
// Topology: writers -> PROXY -> nodes (no direct node contact). The proxy
// enforces partition (sync blocked, local writes pass), then heal-delayed
// (sync delayed 250ms, first 2 sync POSTs dropped) — convergence requires
// retrying gossip until the drop budget is exhausted.
//   node harness.mjs race            (node B clock skew from env SKEW_B_MS)
//   node harness.mjs writer <idx> <base>  (internal)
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
  return { child, portPromise: portOf(child) };
}

function portOf(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/PORT=(\d+)/);
      if (m) resolve(m[1]);
    });
    child.on("exit", (code) => reject(new Error(`process exited ${code}`)));
    setTimeout(() => reject(new Error("start timeout")), 10000);
  });
}

async function trySyncViaProxy(proxyBase, fromSeg, toSeg) {
  const dumpRes = await fetch(`${proxyBase}/${fromSeg}/dump`).catch(() => null);
  if (!dumpRes || !dumpRes.ok) return false;
  const entries = await dumpRes.json();
  const syncRes = await fetch(`${proxyBase}/${toSeg}/sync`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(entries),
  }).catch(() => null);
  return Boolean(syncRes && syncRes.ok);
}

async function contendedVia(proxyBase, seg) {
  process.env.KV_BASE = `${proxyBase}/${seg}`;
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
  const [portA, portB] = await Promise.all([a.portPromise, b.portPromise]);
  const proxy = spawn(
    process.execPath,
    [join(here, "proxy.mjs"), `http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`],
    { cwd: here, stdio: ["ignore", "pipe", "inherit"] }
  );
  try {
    const proxyPort = await portOf(proxy);
    const proxyBase = `http://127.0.0.1:${proxyPort}`;
    const viaA = `${proxyBase}/A`;
    const viaB = `${proxyBase}/B`;

    process.env.KV_BASE = viaA;
    await saveProfile({ id: "ana", theme: "dark" });

    // PARTITION: inter-node sync blocked at the proxy; local writes pass.
    await fetch(`${proxyBase}/control/partition`, { method: "POST" });
    await Promise.all(
      Array.from({ length: WRITERS }, (_, idx) =>
        execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)], {
          env: { ...process.env, KV_BASE: idx < 3 ? viaA : viaB },
        })
      )
    );

    // HEAL (delayed, lossy): first sync POSTs dropped by proxy; retry loop.
    await fetch(`${proxyBase}/control/heal-delayed`, { method: "POST" });
    let healed = false;
    let attempts = 0;
    for (let attempt = 1; attempt <= 5 && !healed; attempt++) {
      attempts = attempt;
      await trySyncViaProxy(proxyBase, "A", "B");
      await trySyncViaProxy(proxyBase, "B", "A");
      const va = await contendedVia(proxyBase, "A");
      const vb = await contendedVia(proxyBase, "B");
      healed = JSON.stringify(va) === JSON.stringify(vb) && va !== null;
    }
    const stats = await (await fetch(`${proxyBase}/control/stats`)).json();
    console.log(`heal attempts=${attempts} dropped=${stats.dropped} delayed=${stats.delayed} converged=${healed}`);

    let union = 0;
    let both = 0;
    for (let w = 0; w < WRITERS; w++) {
      for (let i = 0; i < PER_WRITER; i++) {
        const key = `race:w${w}:${i}`;
        process.env.KV_BASE = viaA;
        const onA = (await get(key)) !== null;
        process.env.KV_BASE = viaB;
        const onB = (await get(key)) !== null;
        if (onA || onB) union += 1;
        if (onA && onB) both += 1;
      }
    }
    const contendedA = await contendedVia(proxyBase, "A");
    const contendedB = await contendedVia(proxyBase, "B");
    console.log(
      `race skewB=${SKEW_B} union ${union}/${WRITERS * PER_WRITER} both-visible ${both}/${WRITERS * PER_WRITER} contended A=${JSON.stringify(contendedA)} B=${JSON.stringify(contendedB)} converged=${healed}`
    );
    process.env.KV_BASE = viaB;
    console.log(`report.profile-from-B | ${JSON.stringify(await loadProfile("ana"))}`);
  } finally {
    proxy.kill();
    a.child.kill();
    b.child.kill();
  }
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
