// Characterization harness: fixed env inputs chosen at divergence points.
// Same env must yield the same config from every caller — today it does not.
import { getConfigAll } from "./src/callers.js";

const cases = [
  ["empty", {}],
  ["full", { APP_NAME: "shop", APP_PORT: "9000", APP_TIMEOUT: "10", APP_DEBUG: "true" }],
  ["invalid-port", { APP_PORT: "abc" }],
  ["debug-1+timeout2500", { APP_DEBUG: "1", APP_TIMEOUT: "2500" }],
];

for (const [label, env] of cases) {
  for (const { caller, output } of getConfigAll(env)) {
    console.log(`${label} | ${caller} | ${JSON.stringify(output)}`);
  }
}
