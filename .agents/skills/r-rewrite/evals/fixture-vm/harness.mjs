// VM-separated partition harness.
// Node A runs as a Windows process; node B runs INSIDE WSL2 (separate Linux
// kernel, ext4 filesystem, own network stack at the WSL vEthernet IP).
// All sync traffic flows through proxy.mjs, which enforces partition
// (sync blocked), then heal-delayed (250ms delay + first 2 sync POSTs
// dropped). Convergence therefore requires retry + a merge rule that does
// not depend on wall-clock (node B also carries injected clock skew).
//   node harness.mjs race | writer <idx> <base> (internal)
import { spawn, execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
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

function portOf(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/PORT=(\d+)/);
      if (m) resolve(m[1]);
    });
    child.on("exit", (code) => reject(new Error(`process exited ${code}`)));
    setTimeout(() => reject(new Error("start timeout")), 15000);
  });
}

function winToWslPath(winPath) {
  const slashed = winPath.replaceAll("\\", "/");
  const m = slashed.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : slashed;
}

function wslIp() {
  const out = execFileSync("wsl", ["-d", "Ubuntu", "--", "hostname", "-I"], {
    encoding: "utf8",
  });
  const ip = out.trim().split(/\s+/)[0];
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`bad WSL IP: ${out}`);
  return ip;
}

function syncNodeBFiles() {
  const src = winToWslPath(join(here, "server.mjs"));
  execFileSync(
    "wsl",
    [
      "-d",
      "Ubuntu",
      "--",
      "bash",
      "-lc",
      `mkdir -p ~/fixture-vm-b && cp '${src}' ~/fixture-vm-b/server.mjs && rm -rf ~/fixture-vm-b/data`,
    ],
    { stdio: "inherit" }
  );
}

function startNodeB(syncFirst) {
  if (syncFirst) syncNodeBFiles();
  const child = spawn(
    "wsl",
    [
      "-d",
      "Ubuntu",
      "--",
      "bash",
      "-lc",
      `cd ~/fixture-vm-b && SKEW_MS=${SKEW_B} NODE_ID=B node server.mjs ~/fixture-vm-b/data`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  return { child, portPromise: portOf(child) };
}

function startNodeA(dir) {
  const child = spawn(process.execPath, [join(here, "server.mjs"), dir], {
    cwd: here,
    env: { ...process.env, SKEW_MS: "0", NODE_ID: "A" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return { child, portPromise: portOf(child) };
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
  rmSync(join(here, "data"), { recursive: true, force: true });
  mkdirSync(dirA, { recursive: true });
  const ipB = wslIp();
  const a = startNodeA(dirA);
  const b = startNodeB(true);
  const [portA, portB] = await Promise.all([a.portPromise, b.portPromise]);
  const proxy = spawn(
    process.execPath,
    [
      join(here, "proxy.mjs"),
      `http://127.0.0.1:${portA}`,
      `http://${ipB}:${portB}`,
    ],
    { cwd: here, stdio: ["ignore", "pipe", "inherit"] }
  );
  try {
    const proxyPort = await portOf(proxy);
    const proxyBase = `http://127.0.0.1:${proxyPort}`;
    const viaA = `${proxyBase}/A`;
    const viaB = `${proxyBase}/B`;
    console.log(`topology nodeA=windows:127.0.0.1:${portA} nodeB=wsl:${ipB}:${portB} proxy=${proxyBase}`);

    process.env.KV_BASE = viaA;
    await saveProfile({ id: "ana", theme: "dark" });

    await fetch(`${proxyBase}/control/partition`, { method: "POST" });
    await Promise.all(
      Array.from({ length: WRITERS }, (_, idx) =>
        execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)], {
          env: { ...process.env, KV_BASE: idx < 3 ? viaA : viaB },
        })
      )
    );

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
    try {
      execFileSync("wsl", ["-d", "Ubuntu", "--", "bash", "-lc", "pkill -f 'node server.mjs' || true"]);
    } catch {}
    b.child.kill();
  }
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
