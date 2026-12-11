// Third divergent copy (reports was never migrated to money-lib) —
// BANKERS rounding (half-to-even).
export function toCents(dollars) {
  const x = dollars * 100;
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}
