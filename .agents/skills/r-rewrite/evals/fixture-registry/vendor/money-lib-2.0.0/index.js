// money-lib v2.0.0 — BREAKING: toCents now TRUNCATES (was half-up in v1),
// and formatCents was renamed to formatMoney. Callers compiled against v1
// semantics silently get different cents after a major bump.
export function toCents(dollars) {
  return Math.floor(dollars * 100);
}

export function formatMoney(cents) {
  return "$" + (cents / 100).toFixed(2);
}
