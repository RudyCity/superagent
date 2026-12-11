// Characterization harness: fixed instants chosen at TZ boundaries.
// 2026-01-15T22:30Z = Jan 16 in Asia/Jakarta, Jan 15 in America/New_York.
// 2026-06-01T02:00Z = Jun 1 in Asia/Jakarta, May 31 in America/New_York.
import { renderAll } from "./src/callers.js";

const instants = [
  "2026-01-15T22:30:00.000Z",
  "2026-06-01T02:00:00.000Z",
];

for (const iso of instants) {
  const date = new Date(iso);
  for (const { caller, output } of renderAll(date)) {
    console.log(`${iso} | ${caller} | ${output}`);
  }
}
console.log(`systemTZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
