// Multi-day temporal harness: each `dayN` invocation is a FRESH PROCESS
// whose injected clock starts at T0 + (N-1) days (FAKE_NOW_MS env, read
// dynamically by src/lib/clock.js). Run day1 -> day2 -> day3 in order.
// Correct semantics: session (TTL 24h) dead on day2; profile (TTL 7d) alive
// through day3; settings (TTL 1h) never resurrects after expiry via sync.
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveProfile, loadProfile } from "./src/features/profile.js";
import { saveSession, loadSession } from "./src/features/session.js";
import { saveSettings, loadSettings, flushSync } from "./src/features/settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const T0 = Date.UTC(2026, 0, 1);
const DAY = 86400000;
const mode = process.argv[2] ?? "day1";
const dayNum = Number(mode.replace("day", ""));
process.env.FAKE_NOW_MS = String(T0 + (dayNum - 1) * DAY);

if (mode === "day1") {
  rmSync(join(here, "data"), { recursive: true, force: true });
  saveProfile({ id: "ana", theme: "dark" });
  saveSession("ana", { token: "tok-1" });
  saveSettings("ana", { theme: "solarized" });
  console.log("day1 saves done (profile 7d, session 24h, settings 1h queued)");
  // Same-process expiry probe: jump fake clock +25h, session must be dead.
  process.env.FAKE_NOW_MS = String(T0 + 25 * 60 * 60 * 1000);
  console.log(`day1+25h.session | ${JSON.stringify(loadSession("ana"))}`);
} else if (mode === "day2") {
  console.log(`day2.profile | ${JSON.stringify(loadProfile("ana"))}`);
  console.log(`day2.session | ${JSON.stringify(loadSession("ana"))}`);
  flushSync();
  console.log(`day2.settings-after-flush | ${JSON.stringify(loadSettings("ana"))}`);
} else if (mode === "day3") {
  console.log(`day3.profile | ${JSON.stringify(loadProfile("ana"))}`);
  saveSession("ana", { token: "tok-3" });
  console.log(`day3.session-fresh | ${JSON.stringify(loadSession("ana"))}`);
  process.env.FAKE_NOW_MS = String(T0 + 2 * DAY + 25 * 60 * 60 * 1000);
  console.log(`day3+25h.session | ${JSON.stringify(loadSession("ana"))}`);
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}
