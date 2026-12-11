// In-container writer (harness runs this via `docker exec`):
//   node writer.mjs seed          PUT profile user:ana to local node
//   node writer.mjs <idx>         10 distinct keys + contended overwrites
// Local base defaults to this container's own server on 127.0.0.1:8080.
import { put } from "./src/client/client.js";

process.env.KV_BASE ??= "http://127.0.0.1:8080";
const mode = process.argv[2] ?? "seed";

if (mode === "seed") {
  await put("user:ana", { id: "ana", theme: "dark" });
  console.log("seed done");
} else {
  const idx = Number(mode);
  const nodeTag = idx < 3 ? "A" : "B";
  for (let i = 0; i < 10; i++) {
    await put(`race:w${idx}:${i}`, { writer: idx, i });
    await put("race:contended", `${nodeTag}-w${idx}-${i}`);
  }
  console.log(`writer ${idx} done`);
}
