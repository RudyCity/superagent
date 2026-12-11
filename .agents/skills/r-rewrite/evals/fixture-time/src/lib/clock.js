// Shared clock source: FAKE_NOW_MS env overrides wall time (simulated days).
// Legacy stores read this inconsistently — that inconsistency is the defect
// surface under test (expiry checked in one store, ignored in others).
export function nowMs() {
  const fake = process.env.FAKE_NOW_MS;
  return fake !== undefined ? Number(fake) : Date.now();
}
