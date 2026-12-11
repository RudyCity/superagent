// Parallel formatter #1 of 3 — implicit LOCAL timezone, MM/DD/YYYY.
// Bug surface: same instant renders different days per machine TZ; no tz policy.
export function formatDateA(date) {
  return date.toLocaleDateString("en-US", {
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
  });
}
