// Parallel formatter #2 of 3 — implicitly UTC via toISOString, YYYY-MM-DD.
// Bug surface: UTC calendar day != local calendar day near midnight (off-by-one).
export function formatDateB(date) {
  return date.toISOString().slice(0, 10);
}
