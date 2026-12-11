// Dial 3 characterization: one logical user record through 3 storage backends.
// Expected-consistent behavior would be: write anywhere (same ns) read back
// anywhere; no stale reads; no mutation leaks. Legacy reality printed below.
import { saveProfile, loadProfile } from "./src/features/profile.js";
import { saveSession, loadSession } from "./src/features/session.js";
import { saveSettings, loadSettings } from "./src/features/settings.js";

const ana = { id: "ana", theme: "dark" };

saveProfile(ana);
console.log(`profile.read-after-write   | ${JSON.stringify(loadProfile("ana"))}`);
console.log(`session.read-same-user     | ${JSON.stringify(loadSession("ana"))}`);
console.log(`settings.read-same-user    | ${JSON.stringify(loadSettings("ana"))}`);

const p = loadProfile("ana");
p.theme = "light";
console.log(`profile.after-mutation     | ${JSON.stringify(loadProfile("ana"))}`);

saveSession("ana", { theme: "dark" });
const s = loadSession("ana");
s.theme = "hacked";
console.log(`session.after-mutation     | ${JSON.stringify(loadSession("ana"))}`);

saveSettings("ana", { theme: "solarized" });
console.log(`settings.read-after-write  | ${JSON.stringify(loadSettings("ana"))}`);
