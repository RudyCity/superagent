import { planName } from "@fixture/billing";
import { toCents } from "./money.js";
import { DEFAULT_TIMEOUT, TIMEOUT_UNIT } from "./config.js";

export const currentUser = () => ({ name: "Ana" });

// Top-level call across the workspace cycle: TDZ crash unless entered via auth.
export const AUTH_LABEL = planName().label;

export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
export const timeout = { value: DEFAULT_TIMEOUT, unit: TIMEOUT_UNIT };
