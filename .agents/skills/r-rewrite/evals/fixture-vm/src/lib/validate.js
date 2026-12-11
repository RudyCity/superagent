export function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

export function isPositiveInt(v) {
  return Number.isInteger(v) && v > 0;
}
