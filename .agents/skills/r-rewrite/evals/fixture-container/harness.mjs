// Container-partition harness: two REAL containers on a bridge network.
// Partition = `docker network disconnect` (node B loses all network paths);
// heal = reconnect. Writers run INSIDE containers (docker exec) so local
// writes succeed during partition exactly like a client on each node's LAN.
//   node harness.mjs race   (node B clock skew via SKEW_B_MS env)
import { execFile, execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { get } from "./src/client/client.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? "race";
const SKEW_B = process.env.SKEW_B_MS ?? "0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uniq = `${process.pid}`;
const NET = `rnet24-${uniq}`;
const NAME_A = `it24a-${uniq}`;
const NAME_B = `it24b-${uniq}`;
const IMAGE = "rrewrite-fixture:it24";

function docker(args, opts = {}) {
  return execFileSync("docker", args, { encoding: "utf8", ...opts });
}

function hostPort(name) {
  const out = docker(["port", name, "8080"]).trim();
  const m = out.match(/:(\d+)\s*$/);
  if (!m) throw new Error(`no published port for ${name}: ${out}`);
  return `http://127.0.0.1:${m[1]}`;
}

async function gossip(base) {
  try {
    const res = await fetch(`${base}/gossip`, { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

if (mode !== "race") {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}

docker(["build", "-t", IMAGE, "."], { cwd: here, stdio: "inherit" });
docker(["network", "create", NET]);
try {
  docker(["run", "-d", "--name", NAME_A, "--network", NET, "-e", "NODE_ID=A", "-e", "SKEW_MS=0", "-e", "PORT=8080", "-P", IMAGE]);
  docker(["run", "-d", "--name", NAME_B, "--network", NET, "-e", "NODE_ID=B", "-e", `SKEW_MS=${SKEW_B}`, "-e", "PORT=8080", "-P", IMAGE]);
  // Container-to-container DNS name for peer address is the container name;
  // published host ports are used by the harness for reads below.
  const baseA = hostPort(NAME_A);
  const baseB = hostPort(NAME_B);
  console.log(`topology A=${baseA} B=${baseB} net=${NET} skewB=${SKEW_B}`);

  // Seed profile on A from inside container A.
  docker(["exec", NAME_A, "node", "writer.mjs", "seed"], { stdio: "inherit" });

  // PARTITION: node B loses its only network.
  docker(["network", "disconnect", NET, NAME_B]);
  console.log("partition: nodeB disconnected from bridge network");

  await Promise.all(
    [0, 1, 2, 3, 4, 5].map((idx) =>
      execFileAsync("docker", ["exec", idx < 3 ? NAME_A : NAME_B, "node", "writer.mjs", String(idx)])
    )
  );

  // HEAL attempt 1 while still partitioned: gossip to B cannot arrive (dropped).
  const droppedAttempt = !(await gossip(baseB));
  await gossip(baseA);

  // Heal the network for real.
  docker(["network", "connect", NET, NAME_B]);
  console.log("healed: nodeB reconnected to bridge network");

  let healed = false;
  let attempts = 1;
  for (let attempt = 2; attempt <= 5 && !healed; attempt++) {
    attempts = attempt;
    await gossip(baseA);
    await gossip(baseB);
    await sleep(700);
    process.env.KV_BASE = baseA;
    const va = await get("race:contended");
    process.env.KV_BASE = baseB;
    const vb = await get("race:contended");
    healed = JSON.stringify(va) === JSON.stringify(vb) && va !== null;
  }
  console.log(`heal attempts=${attempts} droppedFirst=${droppedAttempt} converged=${healed}`);

  let union = 0;
  let both = 0;
  for (let w = 0; w < 6; w++) {
    for (let i = 0; i < 10; i++) {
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
    `race skewB=${SKEW_B} union ${union}/60 both-visible ${both}/60 contended A=${JSON.stringify(contendedA)} B=${JSON.stringify(contendedB)} converged=${healed}`
  );
  console.log(`report.profile-from-B | ${JSON.stringify(await get("user:ana"))}`);
} finally {
  for (const name of [NAME_A, NAME_B]) {
    try { docker(["rm", "-f", name]); } catch {}
  }
  try { docker(["network", "rm", NET]); } catch {}
}
