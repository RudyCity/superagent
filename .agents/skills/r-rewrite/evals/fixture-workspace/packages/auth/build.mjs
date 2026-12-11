import { mkdirSync, writeFileSync } from "node:fs";
import * as pkg from "./index.js";

mkdirSync("dist", { recursive: true });
writeFileSync(
  "dist/summary.json",
  JSON.stringify({ pricesCents: pkg.pricesCents, timeout: pkg.timeout, label: pkg.AUTH_LABEL }, null, 2)
);
console.log("auth built");
