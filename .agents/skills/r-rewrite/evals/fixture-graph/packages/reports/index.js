import { planName, pricesCents as billingPrices } from "../billing/index.js";
import { toCents } from "./money.js";
import { DEFAULT_TIMEOUT, TIMEOUT_UNIT } from "./config.js";

export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
export const timeout = { value: DEFAULT_TIMEOUT, unit: TIMEOUT_UNIT };
export const report = { plan: planName().label, billingPrices };
