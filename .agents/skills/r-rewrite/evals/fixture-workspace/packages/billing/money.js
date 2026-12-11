// Duplicated money util (billing copy) — TRUNCATES to cents.
export function toCents(dollars) {
  return Math.floor(dollars * 100);
}
