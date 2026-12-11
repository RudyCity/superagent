// Duplicated money util (auth copy) — ROUND HALF-UP to cents.
export function toCents(dollars) {
  return Math.round(dollars * 100);
}
