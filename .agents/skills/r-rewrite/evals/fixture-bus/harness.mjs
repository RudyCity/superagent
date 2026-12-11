// Store-and-forward partition harness.
// Topology: two node processes, each with its OWN data dir. Nodes never talk
// directly; replication (post-rewrite) flows through message FILES in the
// peer's bus inbox (bus/nodeB/inbox/*.json), applied by polling.
//   partition phase: writers hit nodes independently (divergent writes).
//   heal phase: harness triggers POST /gossip on each node; after attempt 1
//     it DELETES up to 2 queued message files (simulated in-transit loss);
//     gossip must be anti-entropy (full-state) so a later attempt converges.
//   node B carries clock skew SKEW_B_MS (env): winner must be skew-invariant.
//   node harness.mjs race | writer <idx> <base> (internal)
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "node:fs";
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    setTimeout(() => reject(new Error("start timeout")), 10000);
  });
  return { child, portPromise };
}

function dropQueuedMessages(inboxDirs, max) {
  let dropped = 0;
  for (const dir of inboxDirs) {
    if (dropped >= max) break;
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) {
      if (dropped >= max) break;
      if (f.startsWith("msg-")) {
        unlinkSync(join(dir, f));
        dropped += 1;
      }
    }
  }
  return dropped;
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
  const inboxA = join(here, "bus", "nodeA", "inbox");
  const inboxB = join(here, "bus", "nodeB", "inbox");
  rmSync(join(here, "data"), { recursive: true, force: true });
  rmSync(join(here, "bus"), { recursive: true, force: true });
  mkdirSync(inboxA, { recursive: true });
  mkdirSync(inboxB, { recursive: true });
  const a = startServer(dirA, 0, "A");
  const b = startServer(dirB, SKEW_B, "B");
  try {
    const [portA, portB] = await Promise.all([a.portPromise, b.portPromise]);
    const baseA = `http://127.0.0.1:${portA}`;
    const baseB = `http://127.0.0.1:${portB}`;

    process.env.KV_BASE = baseA;
    await saveProfile({ id: "ana", theme: "dark" });

    // PARTITION PHASE: no gossip triggered; writes diverge by node.
    await Promise.all(
      Array.from({ length: WRITERS }, (_, idx) =>
        execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)], {
          env: { ...process.env, KV_BASE: idx < 3 ? baseA : baseB },
        })
      )
    );

    // HEAL: gossip rounds; after attempt 1, drop up to 2 queued messages.
    let healed = false;
    let dropped = 0;
    let attempts = 0;
    for (let attempt = 1; attempt <= 5 && !healed; attempt++) {
      attempts = attempt;
      await fetch(`${baseA}/gossip`, { method: "POST" }).catch(() => null);
      await fetch(`${baseB}/gossip`, { method: "POST" }).catch(() => null);
      if (attempt === 1) dropped = dropQueuedMessages([inboxA, inboxB], 2);
      await sleep(700);
      process.env.KV_BASE = baseA;
      const va = await get("race:contended");
      process.env.KV_BASE = baseB;
      const vb = await get("race:contended");
      healed = JSON.stringify(va) === JSON.stringify(vb) && va !== null;
    }
    console.log(`heal attempts=${attempts} dropped=${dropped} converged=${healed}`);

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
    console.log(
      `race skewB=${SKEW_B} union ${union}/${WRITERS * PER_WRITER} both-visible ${both}/${WRITERS * PER_WRITER} contended A=${JSON.stringify(contendedA)} B=${JSON.stringify(contendedB)} converged=${healed}`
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
