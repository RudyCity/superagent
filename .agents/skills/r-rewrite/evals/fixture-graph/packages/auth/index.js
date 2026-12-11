import { planName } from "../billing/index.js";
import { toCents } from "./money.js";
import { DEFAULT_TIMEOUT, TIMEOUT_UNIT } from "./config.js";

export const currentUser = () => ({ name: "Ana" });

// Top-level call across the cycle: crashes (TDZ) when the module graph is
// entered via billing/reports first, works when entered via auth.
export const AUTH_LABEL = planName().label;

export const pricesCents = [0.125, 0.375, 10.1].map(toCents);
export const timeout = { value: DEFAULT_TIMEOUT, unit: TIMEOUT_UNIT };
