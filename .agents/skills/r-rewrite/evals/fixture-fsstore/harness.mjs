// Two-phase harness: `write` and `read` run as SEPARATE PROCESSES, so the
// read phase proves what survives a restart against real fs-backed stores.
//   node harness.mjs write   (cleans data/, writes via all 3 features)
//   node harness.mjs read    (fresh process: reads back via all 3 features)
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveProfile, loadProfile } from "./src/features/profile.js";
import { saveSession, loadSession } from "./src/features/session.js";
import { saveSettings, loadSettings } from "./src/features/settings.js";

const phase = process.argv[2] ?? "write";
const dataDir = join(dirname(fileURLToPath(import.meta.url)), "data");

if (phase === "write") {
  rmSync(dataDir, { recursive: true, force: true });
  saveProfile({ id: "ana", theme: "dark" });
  saveSession("ana", { theme: "dark" });
  saveSettings("ana", { theme: "solarized" });
  const s = loadSession("ana");
  s.theme = "hacked";
  console.log(`write.session.after-mutation | ${JSON.stringify(loadSession("ana"))}`);
  console.log("write done");
} else if (phase === "read") {
  console.log(`read.profile  | ${JSON.stringify(loadProfile("ana"))}`);
  console.log(`read.session  | ${JSON.stringify(loadSession("ana"))}`);
  console.log(`read.settings | ${JSON.stringify(loadSettings("ana"))}`);
} else {
  console.error(`unknown phase: ${phase}`);
  process.exit(2);
}
