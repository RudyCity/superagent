// Parallel config parser #2 of 3 — env-only, milliseconds-based timeout.
// Divergences: port default 8080; timeout ALREADY ms (no conversion);
// debug only "1"; parseInt silently truncates invalid ports ("abc" -> NaN->8080 fallback absent).
export function loadConfigB(env) {
  return {
    name: env.APP_NAME ?? "app",
    port: Number.parseInt(env.APP_PORT ?? "8080", 10),
    timeoutMs: Number(env.APP_TIMEOUT ?? 5000),
    debug: env.APP_DEBUG === "1",
  };
}
