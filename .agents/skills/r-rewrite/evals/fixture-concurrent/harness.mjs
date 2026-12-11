// Concurrency characterization harness.
//   node harness.mjs seed            clean data/, write profile via feature
//   node harness.mjs writer <idx>    one process: 15 saves of race:w<idx>:<i>
//   node harness.mjs race            spawn 6 writers CONCURRENTLY, count survivors
//   node harness.mjs report          fresh-process reads (restart survival)
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { saveProfile, loadProfile } from "./src/features/profile.js";
import { loadSession } from "./src/features/session.js";
import { loadSettings } from "./src/features/settings.js";
// CUTOVER NOTE: at rewrite, these two imports move to the single core store
// (same save/load call shape; namespace becomes the first argument).
import { save, load } from "./src/persistence/store.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? "seed";
const WRITERS = 6;
const PER_WRITER = 15;

if (mode === "seed") {
  rmSync(join(here, "data"), { recursive: true, force: true });
  await saveProfile({ id: "ana", theme: "dark" });
  console.log("seed done");
} else if (mode === "writer") {
  const idx = process.argv[3];
  for (let i = 0; i < PER_WRITER; i++) {
    await save(`race:w${idx}:${i}`, { writer: Number(idx), i });
  }
  console.log(`writer ${idx} done`);
} else if (mode === "race") {
  await Promise.all(
    Array.from({ length: WRITERS }, (_, idx) =>
      execFileAsync(process.execPath, [join(here, "harness.mjs"), "writer", String(idx)])
    )
  );
  let survived = 0;
  for (let w = 0; w < WRITERS; w++) {
    for (let i = 0; i < PER_WRITER; i++) {
      if ((await load(`race:w${w}:${i}`)) !== null) survived += 1;
    }
  }
  console.log(`race survived ${survived}/${WRITERS * PER_WRITER}`);
} else if (mode === "report") {
  console.log(`report.profile  | ${JSON.stringify(await loadProfile("ana"))}`);
  console.log(`report.session  | ${JSON.stringify(loadSession("ana"))}`);
  console.log(`report.settings | ${JSON.stringify(await loadSettings("ana"))}`);
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
