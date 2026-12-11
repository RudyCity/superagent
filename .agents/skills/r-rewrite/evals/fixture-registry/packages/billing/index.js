import { toCents } from "money-lib";

// Written against money-lib v1 semantics (half-up) but resolves v2.0.0
// (truncate) from its own dependency declaration — silently wrong cents.
export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
