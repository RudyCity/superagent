import { fireAlert } from "./notify.js";

export function watchLatency(user, ms) {
  return fireAlert(user, `Latency ${ms}ms exceeds threshold`);
}
