import { currentUser } from "../auth/index.js";
import { toCents } from "./money.js";
import { DEFAULT_TIMEOUT, TIMEOUT_UNIT } from "./config.js";

// Cycle: auth imports planName from here; this imports currentUser from auth.
export const planName = () => ({ label: `plan-for-${currentUser().name}` });

export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
export const timeout = { value: DEFAULT_TIMEOUT, unit: TIMEOUT_UNIT };
