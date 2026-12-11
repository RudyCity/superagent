// money-lib v1.0.0 — toCents rounds HALF-UP.
export function toCents(dollars) {
  return Math.round(dollars * 100);
}

export function formatCents(cents) {
  return "$" + (cents / 100).toFixed(2);
}
