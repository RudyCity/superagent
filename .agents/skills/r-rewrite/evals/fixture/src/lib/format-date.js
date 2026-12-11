// Parallel formatter #3 of 3 — manual local components, DD/MM/YYYY.
// Bug surface: third divergent format; hand-rolled padding; local-tz implicit.
export function formatDateC(date) {
  const d = String(date.getDate()).padStart(2, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${d}/${m}/${date.getFullYear()}`;
}
