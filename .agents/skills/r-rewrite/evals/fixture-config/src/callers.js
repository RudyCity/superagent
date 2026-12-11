import { loadConfigA } from "./config/loadA.js";
import { loadConfigB } from "./lib/configB.js";
import { loadConfigC } from "./settings.js";

// Three call sites, one per legacy parser — the migration surface.
export function getConfigAll(env) {
  return [
    { caller: "config/loadA", output: loadConfigA(env) },
    { caller: "lib/configB", output: loadConfigB(env) },
    { caller: "settings", output: loadConfigC(env) },
  ];
}
