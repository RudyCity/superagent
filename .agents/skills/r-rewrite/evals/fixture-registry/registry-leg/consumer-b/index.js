import { toCents } from "money-lib";

// Written for money-lib v1 semantics, but the loose range >=1.0.0 lets the
// registry negotiate the newest major (2.0.0, truncate) — silently wrong.
export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
